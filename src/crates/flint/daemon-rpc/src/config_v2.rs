//! Settings Center v2 daemon RPCs and AI orchestration tools:
//! - Atomic multi-key `patch_config` with optimistic `revision` locking
//! - Authoritative `describe_config` metadata from `openbitfun-config-contracts`
//! - Read-only `get_config_health` separating `disk_file` and `runtime_schema`
//! - Honest `secret_status` / `secret_set` / `secret_clear` (`protected_file`)
//! - Agent MCP tools `settings_find`, `settings_open`, `settings_change`

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock as StdRwLock};

use openbitfun_config_contracts::settings_v2::{
    canonical_descriptors, find_descriptor_by_row_or_path, is_high_risk_relaxation,
    validate_patch_op, AiPermission, ConfigDescriptor, ConfigHealthReport, ConfigPatchErrorItem,
    ConfigPatchKind, ConfigPatchOp, ConfigPatchRequest, ConfigPatchResponse, ConfigValueType,
    DiskFileHealth, HealthIssue, RuntimeSchemaHealth, SecretState, SecretStatus, SecretStorage,
    SettingsChangeItemResult, SettingsChangeRequest, SettingsChangeResponse, SettingsFindEntry,
    SettingsOpenPayload, ValueSource, SETTINGS_OPEN_EVENT,
};
use openbitfun_core::flint_mcp_orchestration::{
    McpToolCallResult, McpToolDefinition, McpToolError, ToolProvider,
};
use serde_json::{json, Map, Value};

use crate::config::{
    atomic_write_json, fill_missing, find_redacted_overwrite, get_by_dot_path,
    get_existing_for_redaction, reconcile_selectors, redact_config_value_for_path,
    remove_by_dot_path, schema_defaults, set_by_dot_path, unwrap_request, validate_model_write,
    ConfigLoadState, ConfigStore,
};
use crate::mcp_orchestration::block_on_daemon;
use crate::{DaemonEventBus, DaemonRouter};

/// Unified secret backend delegating to the real runtime stores instead of an
/// isolated file:
/// - `decision_model` -> `ChatAiStore` (`<user_data>/chat_ai/credentials.json`)
/// - `web_search` / `web_search:<provider>` -> `ChatAiStore` (`<user_data>/chat_ai/credentials.json`)
/// - `proxy_auth` -> `ConfigStore` (`app.json` `ai.proxy.{username,password}`)
pub struct SettingsSecretStore {
    config: Option<Arc<ConfigStore>>,
    config_path: PathBuf,
    credentials_path: PathBuf,
    chat_ai: StdRwLock<Option<Arc<crate::chat_ai::ChatAiStore>>>,
    file_lock: tokio::sync::Mutex<()>,
}

fn default_credentials_path_from_config(config_path: &Path) -> PathBuf {
    let config_dir = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let user_root = config_dir.parent().unwrap_or(config_dir);
    user_root.join("data").join("chat_ai").join("credentials.json")
}

fn parse_proxy_auth_value(raw: &str) -> (String, String) {
    let trimmed = raw.trim();
    if trimmed.starts_with('{') {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(trimmed) {
            let user = obj
                .get("username")
                .or_else(|| obj.get("user"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let pass = obj
                .get("password")
                .or_else(|| obj.get("pass"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            return (user, pass);
        }
    }
    if let Some((user, pass)) = trimmed.split_once(':') {
        return (user.to_string(), pass.to_string());
    }
    (String::new(), trimmed.to_string())
}

impl SettingsSecretStore {
    pub fn from_config_path(config_path: &Path) -> Self {
        Self {
            config: None,
            config_path: config_path.to_path_buf(),
            credentials_path: default_credentials_path_from_config(config_path),
            chat_ai: StdRwLock::new(None),
            file_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn from_config_store(config: Arc<ConfigStore>) -> Self {
        let config_path = config.path().to_path_buf();
        Self {
            credentials_path: default_credentials_path_from_config(&config_path),
            config_path,
            config: Some(config),
            chat_ai: StdRwLock::new(None),
            file_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn attach_chat_ai_store(&self, store: Arc<crate::chat_ai::ChatAiStore>) {
        if let Ok(mut guard) = self.chat_ai.write() {
            *guard = Some(store);
        }
    }

    fn chat_ai_store(&self) -> Option<Arc<crate::chat_ai::ChatAiStore>> {
        self.chat_ai.read().ok().and_then(|g| g.clone())
    }

    pub fn credentials_file_path(&self) -> PathBuf {
        if let Some(store) = self.chat_ai_store() {
            return store.credentials_path();
        }
        self.credentials_path.clone()
    }

    fn read_credentials_json(path: &Path) -> Result<Value, String> {
        match fs::read_to_string(path) {
            Ok(raw) => serde_json::from_str::<Value>(&raw)
                .map_err(|err| format!("Failed to parse credentials store: {err}")),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(json!({
                "webSearch": {},
                "decisionModelSecret": Value::Null,
            })),
            Err(err) => Err(format!("Failed to read credentials store: {err}")),
        }
    }

    fn write_credentials_json(path: &Path, value: &Value) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|err| format!("Failed to create credentials directory: {err}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
            }
        }
        atomic_write_json(path, value)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
        }
        Ok(())
    }

    fn parse_web_search_key(key: &str) -> Option<Option<&str>> {
        if key == "web_search" {
            return Some(None);
        }
        key.strip_prefix("web_search:")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(Some)
    }

    pub async fn status(&self, key: &str) -> SecretStatus {
        let trimmed = key.trim();
        let state = if trimmed == "decision_model" {
            if let Some(store) = self.chat_ai_store() {
                if store.decision_model_secret_configured().await {
                    SecretState::Configured
                } else {
                    SecretState::NotConfigured
                }
            } else {
                let _guard = self.file_lock.lock().await;
                match Self::read_credentials_json(&self.credentials_path) {
                    Ok(doc) => {
                        if doc
                            .get("decisionModelSecret")
                            .and_then(Value::as_str)
                            .is_some_and(|v| !v.trim().is_empty())
                        {
                            SecretState::Configured
                        } else {
                            SecretState::NotConfigured
                        }
                    }
                    Err(_) => SecretState::Unavailable,
                }
            }
        } else if let Some(provider_opt) = Self::parse_web_search_key(trimmed) {
            if let Some(store) = self.chat_ai_store() {
                let configured = match provider_opt {
                    Some(provider) => store.web_search_secret_configured(provider).await,
                    None => store.any_web_search_secret_configured().await,
                };
                if configured {
                    SecretState::Configured
                } else {
                    SecretState::NotConfigured
                }
            } else {
                let _guard = self.file_lock.lock().await;
                match Self::read_credentials_json(&self.credentials_path) {
                    Ok(doc) => {
                        let map = doc.get("webSearch").and_then(Value::as_object);
                        let configured = match provider_opt {
                            Some(provider) => {
                                let p = provider.to_ascii_lowercase();
                                map.and_then(|m| m.get(&p))
                                    .and_then(Value::as_str)
                                    .is_some_and(|v| !v.trim().is_empty())
                            }
                            None => map.is_some_and(|m| {
                                m.values()
                                    .any(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                            }),
                        };
                        if configured {
                            SecretState::Configured
                        } else {
                            SecretState::NotConfigured
                        }
                    }
                    Err(_) => SecretState::Unavailable,
                }
            }
        } else if trimmed == "proxy_auth" {
            let root = if let Some(cfg) = &self.config {
                cfg.get_all().await
            } else {
                let _guard = self.file_lock.lock().await;
                match fs::read_to_string(&self.config_path) {
                    Ok(raw) => serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({})),
                    Err(_) => json!({}),
                }
            };
            let has_user = get_by_dot_path(&root, "ai.proxy.username")
                .and_then(Value::as_str)
                .is_some_and(|v| !v.trim().is_empty());
            let has_pass = get_by_dot_path(&root, "ai.proxy.password")
                .and_then(Value::as_str)
                .is_some_and(|v| !v.trim().is_empty());
            if has_user || has_pass {
                SecretState::Configured
            } else {
                SecretState::NotConfigured
            }
        } else {
            SecretState::Unavailable
        };

        SecretStatus {
            key: trimmed.to_string(),
            state,
            storage: SecretStorage::ProtectedFile,
        }
    }

    pub async fn set(&self, key: &str, value: &str) -> Result<SecretStatus, String> {
        self.set_with_events(key, value, None).await
    }

    pub async fn set_with_events(
        &self,
        key: &str,
        value: &str,
        events: Option<&DaemonEventBus>,
    ) -> Result<SecretStatus, String> {
        let trimmed_key = key.trim();
        let trimmed_val = value.trim();
        if trimmed_key.is_empty() {
            return Err("Secret 'key' must not be empty".to_string());
        }
        if trimmed_val.is_empty() {
            return Err("Secret 'value' must not be empty".to_string());
        }
        if trimmed_val == "[REDACTED]" {
            return Err(format!(
                "Refusing to overwrite secret '{trimmed_key}' with '[REDACTED]' placeholder"
            ));
        }

        if trimmed_key == "decision_model" {
            if let Some(store) = self.chat_ai_store() {
                store.set_decision_model_secret(trimmed_val.to_string()).await?;
            } else {
                let _guard = self.file_lock.lock().await;
                let mut doc = Self::read_credentials_json(&self.credentials_path)?;
                if !doc.is_object() {
                    doc = json!({});
                }
                doc["decisionModelSecret"] = Value::String(trimmed_val.to_string());
                Self::write_credentials_json(&self.credentials_path, &doc)?;
            }
        } else if let Some(provider_opt) = Self::parse_web_search_key(trimmed_key) {
            let provider = provider_opt.unwrap_or("tavily").to_ascii_lowercase();
            if let Some(store) = self.chat_ai_store() {
                store
                    .set_web_search_secret(&provider, trimmed_val.to_string())
                    .await?;
            } else {
                let _guard = self.file_lock.lock().await;
                let mut doc = Self::read_credentials_json(&self.credentials_path)?;
                if !doc.is_object() {
                    doc = json!({});
                }
                if !doc.get("webSearch").is_some_and(Value::is_object) {
                    doc["webSearch"] = json!({});
                }
                doc["webSearch"][&provider] = Value::String(trimmed_val.to_string());
                Self::write_credentials_json(&self.credentials_path, &doc)?;
            }
        } else if trimmed_key == "proxy_auth" {
            let (username, password) = parse_proxy_auth_value(trimmed_val);
            if username.is_empty() && password.is_empty() {
                return Err("Secret 'proxy_auth' must contain a non-empty username or password".to_string());
            }
            if let Some(cfg) = &self.config {
                let fallback_bus = DaemonEventBus::new(4);
                let bus = events.unwrap_or(&fallback_bus);
                cfg.set_path("ai.proxy.username", Value::String(username), bus).await?;
                cfg.set_path("ai.proxy.password", Value::String(password), bus).await?;
            } else {
                let _guard = self.file_lock.lock().await;
                let mut root = match fs::read_to_string(&self.config_path) {
                    Ok(raw) => serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({})),
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => json!({}),
                    Err(err) => return Err(format!("Failed to read config for proxy_auth: {err}")),
                };
                set_by_dot_path(&mut root, "ai.proxy.username", Value::String(username))?;
                set_by_dot_path(&mut root, "ai.proxy.password", Value::String(password))?;
                atomic_write_json(&self.config_path, &root)?;
            }
        } else {
            return Err(format!("Unsupported secret key: '{trimmed_key}'"));
        }

        Ok(SecretStatus {
            key: trimmed_key.to_string(),
            state: SecretState::Configured,
            storage: SecretStorage::ProtectedFile,
        })
    }

    pub async fn clear(&self, key: &str) -> Result<SecretStatus, String> {
        self.clear_with_events(key, None).await
    }

    pub async fn clear_with_events(
        &self,
        key: &str,
        events: Option<&DaemonEventBus>,
    ) -> Result<SecretStatus, String> {
        let trimmed = key.trim();
        if trimmed.is_empty() {
            return Err("Secret 'key' must not be empty".to_string());
        }

        if trimmed == "decision_model" {
            if let Some(store) = self.chat_ai_store() {
                store.clear_decision_model_secret().await?;
            } else {
                let _guard = self.file_lock.lock().await;
                let mut doc = Self::read_credentials_json(&self.credentials_path)?;
                if let Some(obj) = doc.as_object_mut() {
                    obj.insert("decisionModelSecret".to_string(), Value::Null);
                }
                Self::write_credentials_json(&self.credentials_path, &doc)?;
            }
        } else if let Some(provider_opt) = Self::parse_web_search_key(trimmed) {
            if let Some(store) = self.chat_ai_store() {
                match provider_opt {
                    Some(provider) => store.clear_web_search_secret(provider).await?,
                    None => {
                        let _guard = self.file_lock.lock().await;
                        for known in ["tavily", "exa", "brave", "serper", "bing"] {
                            let _ = store.clear_web_search_secret(known).await;
                        }
                    }
                }
            } else {
                let _guard = self.file_lock.lock().await;
                let mut doc = Self::read_credentials_json(&self.credentials_path)?;
                if let Some(map) = doc.get_mut("webSearch").and_then(Value::as_object_mut) {
                    match provider_opt {
                        Some(provider) => {
                            map.remove(&provider.to_ascii_lowercase());
                        }
                        None => {
                            map.clear();
                        }
                    }
                }
                Self::write_credentials_json(&self.credentials_path, &doc)?;
            }
        } else if trimmed == "proxy_auth" {
            if let Some(cfg) = &self.config {
                let fallback_bus = DaemonEventBus::new(4);
                let bus = events.unwrap_or(&fallback_bus);
                cfg.reset_path(Some("ai.proxy.username"), bus).await?;
                cfg.reset_path(Some("ai.proxy.password"), bus).await?;
            } else {
                let _guard = self.file_lock.lock().await;
                if self.config_path.exists() {
                    let mut root = match fs::read_to_string(&self.config_path) {
                        Ok(raw) => serde_json::from_str::<Value>(&raw).unwrap_or_else(|_| json!({})),
                        Err(err) => return Err(format!("Failed to read config for proxy_auth: {err}")),
                    };
                    let _ = remove_by_dot_path(&mut root, "ai.proxy.username");
                    let _ = remove_by_dot_path(&mut root, "ai.proxy.password");
                    atomic_write_json(&self.config_path, &root)?;
                }
            }
        } else {
            return Err(format!("Unsupported secret key: '{trimmed}'"));
        }

        Ok(SecretStatus {
            key: trimmed.to_string(),
            state: SecretState::NotConfigured,
            storage: SecretStorage::ProtectedFile,
        })
    }
}

impl ConfigStore {
    pub async fn revision(&self) -> u64 {
        self.state.lock().await.revision
    }

    /// Atomically validates every operation against `canonical_descriptors` and commits
    /// them as one revision bump + single disk write. Any validation failure or revision
    /// conflict rejects the whole batch with structured per-path errors.
    pub async fn patch_atomic(
        &self,
        request: ConfigPatchRequest,
        events: &DaemonEventBus,
    ) -> Result<ConfigPatchResponse, Vec<ConfigPatchErrorItem>> {
        if request.ops.is_empty() {
            let rev = self.revision().await;
            return Ok(ConfigPatchResponse {
                revision: rev,
                effective_values: Map::new(),
            });
        }

        let mut errors: Vec<ConfigPatchErrorItem> = Vec::new();
        for op in &request.ops {
            if let Err(err) = validate_patch_op(op) {
                errors.push(err);
            }
        }
        if !errors.is_empty() {
            return Err(errors);
        }

        let _io_guard = self.io_lock.lock().await;
        if let Err(msg) = self.ensure_writable_locked().await {
            return Err(vec![ConfigPatchErrorItem::new("", "unreadable", msg)]);
        }

        let (candidate, new_revision, effective_values, changed_events) = {
            let guard = self.state.lock().await;
            if let Some(expected) = request.expected_revision {
                if guard.revision != expected {
                    return Err(vec![ConfigPatchErrorItem::new(
                        "",
                        "revision_conflict",
                        format!(
                            "Expected config revision {expected}, but current revision is {}",
                            guard.revision
                        ),
                    )]);
                }
            }
            let mut next = guard.data.clone();
            if next.get("product_id").is_none() {
                fill_missing(&mut next, schema_defaults());
            }
            let mut apply_errors = Vec::new();
            let mut effective = Map::new();
            let mut emitted = Vec::new();
            let mut touched_ai_models = false;
            let mut touched_default_models = false;
            let mut touched_compaction = false;
            for op in &request.ops {
                let path = op.path.trim();
                if matches!(path, "ai" | "ai.models" | "ai.default_models") {
                    touched_ai_models = true;
                }
                if path == "ai.default_models"
                    || (path == "ai" && op.value.as_ref().and_then(|v| v.get("default_models")).is_some())
                {
                    touched_default_models = true;
                }
                if path == "ai" || path == "ai.compaction" || path.starts_with("ai.compaction.") {
                    touched_compaction = true;
                }
                let res = match op.op {
                    ConfigPatchKind::Set => {
                        let value = op.value.clone().unwrap_or(Value::Null);
                        let existing = get_existing_for_redaction(&next, path);
                        if let Some(hit) = find_redacted_overwrite(existing, &value, path) {
                            apply_errors.push(ConfigPatchErrorItem::new(
                                hit,
                                "redacted_overwrite",
                                "Refusing to overwrite live value with '[REDACTED]' placeholder",
                            ));
                            continue;
                        }
                        set_by_dot_path(&mut next, path, value)
                    }
                    ConfigPatchKind::Unset => remove_by_dot_path(&mut next, path).map(|_| ()),
                };
                if let Err(msg) = res {
                    apply_errors.push(ConfigPatchErrorItem::new(path, "apply_failed", msg));
                    continue;
                }
                let eff = match op.op {
                    ConfigPatchKind::Set => get_by_dot_path(&next, path)
                        .cloned()
                        .unwrap_or(Value::Null),
                    ConfigPatchKind::Unset => get_by_dot_path(&next, path)
                        .cloned()
                        .or_else(|| {
                            canonical_descriptors()
                                .iter()
                                .find(|tpl| tpl.path == path)
                                .map(|tpl| tpl.default_value.clone())
                        })
                        .unwrap_or(Value::Null),
                };
                let redacted = redact_config_value_for_path(path, &eff);
                emitted.push((path.to_string(), redacted.clone()));
                effective.insert(path.to_string(), redacted);
            }
            if !apply_errors.is_empty() {
                return Err(apply_errors);
            }
            if touched_ai_models {
                match validate_model_write(&guard.data, &mut next, true) {
                    Ok(models) => {
                        if !touched_default_models {
                            if let Err(msg) = reconcile_selectors(&mut next, models) {
                                return Err(vec![ConfigPatchErrorItem::new(
                                    "ai.models",
                                    "domain_validation_failed",
                                    msg,
                                )]);
                            }
                        }
                    }
                    Err(msg) => {
                        return Err(vec![ConfigPatchErrorItem::new(
                            "ai.models",
                            "domain_validation_failed",
                            msg,
                        )]);
                    }
                }
            }
            if touched_compaction {
                if let Some(policy) = next.pointer("/ai/compaction").filter(|p| !p.is_null()) {
                    if let Err(err) = serde_json::from_value::<flint_kernel::CompactionConfig>(policy.clone()) {
                        return Err(vec![ConfigPatchErrorItem::new(
                            "ai.compaction",
                            "domain_validation_failed",
                            format!("Invalid ai.compaction configuration: {err}"),
                        )]);
                    }
                }
            }
            let next_rev = guard.revision + 1;
            (next, next_rev, effective, emitted)
        };

        let disk_path = self.path.clone();
        let disk_value = candidate.clone();
        let write_res =
            tokio::task::spawn_blocking(move || atomic_write_json(&disk_path, &disk_value)).await;
        match write_res {
            Ok(Ok(())) => {}
            Ok(Err(err)) => {
                return Err(vec![ConfigPatchErrorItem::new("", "io_error", err)]);
            }
            Err(err) => {
                return Err(vec![ConfigPatchErrorItem::new(
                    "",
                    "io_error",
                    format!("Config patch write task failed: {err}"),
                )]);
            }
        }

        {
            let mut guard = self.state.lock().await;
            guard.data = candidate;
            guard.load_state = ConfigLoadState::Loaded;
            guard.revision = new_revision;
        }
        drop(_io_guard);
        self.sync_global_config_manager().await;

        for (path, value) in changed_events {
            events.emit(
                "config://changed",
                json!({ "path": path, "value": value, "revision": new_revision }),
            );
        }

        Ok(ConfigPatchResponse {
            revision: new_revision,
            effective_values,
        })
    }

    pub async fn describe_config(&self, secrets: &SettingsSecretStore) -> Vec<ConfigDescriptor> {
        let mut secret_states = HashMap::new();
        for tpl in canonical_descriptors() {
            if tpl.value_type == ConfigValueType::Secret {
                if let Some(k) = tpl.secret_key {
                    secret_states.insert(k, secrets.status(k).await.state);
                }
            }
        }
        let guard = self.state.lock().await;
        canonical_descriptors()
            .iter()
            .map(|tpl| {
                let (effective_value, value_source) = if tpl.value_type == ConfigValueType::Secret {
                    let st = tpl
                        .secret_key
                        .and_then(|k| secret_states.get(k).copied())
                        .unwrap_or(SecretState::Unavailable);
                    let label = match st {
                        SecretState::Configured => json!("configured"),
                        SecretState::NotConfigured => json!("not_configured"),
                        SecretState::Unavailable => json!("unavailable"),
                    };
                    (label, ValueSource::User)
                } else if let Some(val) = get_by_dot_path(&guard.data, tpl.path) {
                    (redact_config_value_for_path(tpl.path, val), ValueSource::User)
                } else {
                    (tpl.default_value.clone(), ValueSource::Default)
                };

                ConfigDescriptor {
                    path: tpl.path.to_string(),
                    row_id: tpl.row_id.to_string(),
                    label: tpl.label.to_string(),
                    group: tpl.group.to_string(),
                    value_type: tpl.value_type,
                    nullable: tpl.nullable,
                    default_value: tpl.default_value.clone(),
                    effective_value,
                    value_source,
                    min: tpl.min,
                    max: tpl.max,
                    allowed_values: tpl.allowed_values.iter().map(|s| s.to_string()).collect(),
                    apply_policy: tpl.apply_policy,
                    ai_permission: tpl.ai_permission,
                    secret_key: tpl.secret_key.map(str::to_string),
                    aliases: tpl.aliases.iter().map(|s| s.to_string()).collect(),
                }
            })
            .collect()
    }

    /// Read-only health report separating on-disk JSON parsing from in-memory schema checks.
    /// Never modifies or repairs the file on disk.
    pub async fn health_report(&self) -> ConfigHealthReport {
        let disk_path = self.path.clone();
        let disk_file = tokio::task::spawn_blocking(move || inspect_disk_file(&disk_path))
            .await
            .unwrap_or_else(|err| DiskFileHealth {
                path: self.path.to_string_lossy().to_string(),
                exists: false,
                readable: false,
                parse_ok: false,
                error: Some(format!("Health task failed: {err}")),
                line: None,
                column: None,
            });

        let guard = self.state.lock().await;
        let mut errors = Vec::new();
        let mut warnings = Vec::new();
        for tpl in canonical_descriptors() {
            if tpl.value_type == ConfigValueType::Secret {
                continue;
            }
            if let Some(val) = get_by_dot_path(&guard.data, tpl.path) {
                let check = ConfigPatchOp {
                    path: tpl.path.to_string(),
                    op: ConfigPatchKind::Set,
                    value: Some(val.clone()),
                };
                if let Err(item) = validate_patch_op(&check) {
                    errors.push(HealthIssue {
                        severity: "error".to_string(),
                        path: Some(item.path),
                        message: item.message,
                    });
                }
            }
        }
        match &guard.load_state {
            ConfigLoadState::Missing => {
                warnings.push(HealthIssue {
                    severity: "warning".to_string(),
                    path: None,
                    message: "Config file does not exist yet; running with defaults".to_string(),
                });
            }
            ConfigLoadState::Unreadable(reason) => {
                errors.push(HealthIssue {
                    severity: "error".to_string(),
                    path: None,
                    message: format!("Config file is unreadable: {reason}"),
                });
            }
            ConfigLoadState::Loaded => {}
        }
        ConfigHealthReport {
            revision: guard.revision,
            disk_file,
            runtime_schema: RuntimeSchemaHealth {
                ok: errors.is_empty(),
                errors,
                warnings,
            },
        }
    }
}

fn inspect_disk_file(path: &Path) -> DiskFileHealth {
    let path_str = path.to_string_lossy().to_string();
    match fs::read_to_string(path) {
        Ok(content) => {
            let trimmed = content.strip_prefix('\u{feff}').unwrap_or(&content);
            match serde_json::from_str::<Value>(trimmed) {
                Ok(Value::Object(_)) => DiskFileHealth {
                    path: path_str,
                    exists: true,
                    readable: true,
                    parse_ok: true,
                    error: None,
                    line: None,
                    column: None,
                },
                Ok(_) => DiskFileHealth {
                    path: path_str,
                    exists: true,
                    readable: true,
                    parse_ok: false,
                    error: Some("Root JSON value must be an object".to_string()),
                    line: Some(1),
                    column: Some(1),
                },
                Err(err) => DiskFileHealth {
                    path: path_str,
                    exists: true,
                    readable: true,
                    parse_ok: false,
                    error: Some(err.to_string()),
                    line: Some(err.line()),
                    column: Some(err.column()),
                },
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => DiskFileHealth {
            path: path_str,
            exists: false,
            readable: true,
            parse_ok: true,
            error: None,
            line: None,
            column: None,
        },
        Err(err) => DiskFileHealth {
            path: path_str,
            exists: true,
            readable: false,
            parse_ok: false,
            error: Some(err.to_string()),
            line: None,
            column: None,
        },
    }
}

pub fn register_config_v2_commands(router: &mut DaemonRouter, store: Arc<ConfigStore>) {
    let secrets = Arc::new(SettingsSecretStore::from_config_store(Arc::clone(&store)));
    register_config_v2_commands_with_secrets(router, store, secrets);
}

pub fn register_config_v2_commands_with_secrets(
    router: &mut DaemonRouter,
    store: Arc<ConfigStore>,
    secrets: Arc<SettingsSecretStore>,
) {

    {
        let store = Arc::clone(&store);
        router.register("patch_config", move |params, events| {
            let store = Arc::clone(&store);
            async move {
                let req_val = unwrap_request(&params).clone();
                let req: ConfigPatchRequest = serde_json::from_value(req_val)
                    .map_err(|err| format!("Invalid patch_config request: {err}"))?;
                match store.patch_atomic(req, &events).await {
                    Ok(resp) => serde_json::to_value(resp).map_err(|e| e.to_string()),
                    Err(errors) => Err(serde_json::to_string(&json!({
                        "code": "CONFIG_PATCH_REJECTED",
                        "errors": errors,
                    }))
                    .unwrap_or_else(|_| "CONFIG_PATCH_REJECTED".to_string())),
                }
            }
        });
    }

    {
        let store = Arc::clone(&store);
        let secrets = Arc::clone(&secrets);
        router.register("describe_config", move |_params, _events| {
            let store = Arc::clone(&store);
            let secrets = Arc::clone(&secrets);
            async move {
                let descriptors = store.describe_config(&secrets).await;
                let revision = store.revision().await;
                Ok(json!({ "revision": revision, "descriptors": descriptors }))
            }
        });
    }

    {
        let store = Arc::clone(&store);
        router.register("get_config_health", move |_params, _events| {
            let store = Arc::clone(&store);
            async move {
                let report = store.health_report().await;
                serde_json::to_value(report).map_err(|e| e.to_string())
            }
        });
    }

    {
        let secrets = Arc::clone(&secrets);
        router.register("secret_status", move |params, _events| {
            let secrets = Arc::clone(&secrets);
            async move {
                let req = unwrap_request(&params);
                let key = req
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'key' parameter".to_string())?;
                serde_json::to_value(secrets.status(key).await).map_err(|e| e.to_string())
            }
        });
    }

    {
        let secrets = Arc::clone(&secrets);
        router.register("secret_set", move |params, events| {
            let secrets = Arc::clone(&secrets);
            async move {
                let req = unwrap_request(&params);
                let key = req
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'key' parameter".to_string())?;
                let value = req
                    .get("value")
                    .or_else(|| req.get("secret"))
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'value' parameter".to_string())?;
                serde_json::to_value(secrets.set_with_events(key, value, Some(&events)).await?)
                    .map_err(|e| e.to_string())
            }
        });
    }

    {
        let secrets = Arc::clone(&secrets);
        router.register("secret_clear", move |params, events| {
            let secrets = Arc::clone(&secrets);
            async move {
                let req = unwrap_request(&params);
                let key = req
                    .get("key")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "Missing 'key' parameter".to_string())?;
                serde_json::to_value(secrets.clear_with_events(key, Some(&events)).await?)
                    .map_err(|e| e.to_string())
            }
        });
    }

    router.register("settings_open_event", move |params, events| async move {
        let req = unwrap_request(&params);
        let row_id = req
            .get("row_id")
            .or_else(|| req.get("rowId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Missing 'row_id' parameter".to_string())?;
        let payload = SettingsOpenPayload {
            row_id: row_id.to_string(),
        };
        let value = serde_json::to_value(&payload).map_err(|e| e.to_string())?;
        events.emit(SETTINGS_OPEN_EVENT, value.clone());
        Ok(value)
    });
}

/// Overlay MCP provider exposing `settings_find`, `settings_open`, `settings_change`.
pub struct SettingsToolsOverlayProvider {
    inner: Arc<dyn ToolProvider>,
    config: Arc<ConfigStore>,
    secrets: Arc<SettingsSecretStore>,
    events: Arc<StdRwLock<Option<DaemonEventBus>>>,
}

impl SettingsToolsOverlayProvider {
    pub fn new(
        inner: Arc<dyn ToolProvider>,
        config: Arc<ConfigStore>,
        events: Arc<StdRwLock<Option<DaemonEventBus>>>,
    ) -> Self {
        let secrets = Arc::new(SettingsSecretStore::from_config_store(Arc::clone(&config)));
        Self {
            inner,
            config,
            secrets,
            events,
        }
    }

    pub fn with_secrets(
        inner: Arc<dyn ToolProvider>,
        config: Arc<ConfigStore>,
        secrets: Arc<SettingsSecretStore>,
        events: Arc<StdRwLock<Option<DaemonEventBus>>>,
    ) -> Self {
        Self {
            inner,
            config,
            secrets,
            events,
        }
    }

    async fn run_find(&self, query: Option<&str>) -> Value {
        let q = query.unwrap_or("").trim().to_lowercase();
        let descriptors = self.config.describe_config(&self.secrets).await;
        let revision = self.config.revision().await;
        let items: Vec<SettingsFindEntry> = descriptors
            .into_iter()
            .filter(|d| {
                if q.is_empty() {
                    return true;
                }
                let hay = format!(
                    "{} {} {} {} {}",
                    d.row_id,
                    d.path,
                    d.label,
                    d.group,
                    d.aliases.join(" ")
                )
                .to_lowercase();
                hay.contains(&q)
            })
            .map(|d| SettingsFindEntry {
                row_id: d.row_id,
                path: d.path,
                label: d.label,
                group: d.group,
                effective_value: d.effective_value,
                apply_policy: d.apply_policy,
                ai_permission: d.ai_permission,
                min: d.min,
                max: d.max,
                allowed_values: d.allowed_values,
            })
            .collect();
        json!({ "revision": revision, "items": items })
    }

    async fn run_change(&self, req: SettingsChangeRequest) -> SettingsChangeResponse {
        let current_snapshot = self.config.get_all().await;
        let mut ops = Vec::new();
        let mut previous_by_path: HashMap<String, Value> = HashMap::new();
        let mut row_by_path: HashMap<String, String> = HashMap::new();
        let mut needs_confirmation = Vec::new();
        let mut redirect_to_open = Vec::new();
        let mut errors = Vec::new();

        for item in req.changes {
            let key = item
                .row_id
                .as_deref()
                .or(item.path.as_deref())
                .unwrap_or("")
                .trim();
            let Some(tpl) = find_descriptor_by_row_or_path(key) else {
                errors.push(ConfigPatchErrorItem::new(
                    key,
                    "unknown_setting",
                    format!("Unknown setting '{key}'"),
                ));
                continue;
            };
            if tpl.ai_permission == AiPermission::OpenOnly || tpl.value_type == ConfigValueType::Secret {
                redirect_to_open.push(SettingsChangeItemResult {
                    row_id: tpl.row_id.to_string(),
                    path: tpl.path.to_string(),
                    status: "open_only".to_string(),
                    previous_value: None,
                    new_value: None,
                    message: Some(format!("Use settings_open('{}') to edit this setting safely", tpl.row_id)),
                });
                continue;
            }
            if tpl.ai_permission == AiPermission::Read {
                errors.push(ConfigPatchErrorItem::new(
                    tpl.path,
                    "read_only",
                    "This setting is read-only for AI agents",
                ));
                continue;
            }
            if is_high_risk_relaxation(tpl.path, item.value.as_ref()) {
                needs_confirmation.push(SettingsChangeItemResult {
                    row_id: tpl.row_id.to_string(),
                    path: tpl.path.to_string(),
                    status: "needs_confirmation".to_string(),
                    previous_value: get_by_dot_path(&current_snapshot, tpl.path).cloned(),
                    new_value: item.value.clone(),
                    message: Some("Relaxing this security boundary requires explicit user confirmation".to_string()),
                });
                continue;
            }
            let prev = get_by_dot_path(&current_snapshot, tpl.path)
                .cloned()
                .unwrap_or_else(|| tpl.default_value.clone());
            previous_by_path.insert(tpl.path.to_string(), prev);
            row_by_path.insert(tpl.path.to_string(), tpl.row_id.to_string());
            ops.push(ConfigPatchOp {
                path: tpl.path.to_string(),
                op: item.op,
                value: item.value,
            });
        }

        let mut results = Vec::new();
        let mut final_rev = self.config.revision().await;
        if !ops.is_empty() && errors.is_empty() {
            let bus = self
                .events
                .read()
                .ok()
                .and_then(|g| g.clone())
                .unwrap_or_else(|| DaemonEventBus::new(16));
            match self
                .config
                .patch_atomic(
                    ConfigPatchRequest {
                        expected_revision: req.expected_revision,
                        ops,
                    },
                    &bus,
                )
                .await
            {
                Ok(resp) => {
                    final_rev = resp.revision;
                    for (path, new_val) in resp.effective_values {
                        results.push(SettingsChangeItemResult {
                            row_id: row_by_path.remove(&path).unwrap_or_else(|| path.clone()),
                            previous_value: previous_by_path.remove(&path),
                            new_value: Some(new_val),
                            path,
                            status: "applied".to_string(),
                            message: None,
                        });
                    }
                }
                Err(errs) => errors.extend(errs),
            }
        }

        SettingsChangeResponse {
            revision: final_rev,
            results,
            needs_confirmation,
            redirect_to_open,
            errors,
        }
    }
}

impl ToolProvider for SettingsToolsOverlayProvider {
    fn list_tools(&self) -> Vec<McpToolDefinition> {
        let mut tools = self.inner.list_tools();
        tools.push(McpToolDefinition {
            name: "settings_find".to_string(),
            description: "Search managed Flint settings with current effective values, ranges, and AI permission levels (never exposes secret plaintext).".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional search query matching row id, path, label, or alias." }
                },
                "additionalProperties": false
            }),
        });
        tools.push(McpToolDefinition {
            name: "settings_open".to_string(),
            description: "Open Settings Center in the desktop UI, navigate directly to row_id, and flash highlight it for 1.2s.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "row_id": { "type": "string", "description": "Target settings row ID (e.g. stream-timeouts, permissions.decisionKey)." }
                },
                "required": ["row_id"],
                "additionalProperties": false
            }),
        });
        tools.push(McpToolDefinition {
            name: "settings_change".to_string(),
            description: "Atomically update allowed settings via optimistic revision locking. High-risk relaxations require user confirmation; secrets redirect to settings_open.".to_string(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "expected_revision": { "type": "integer" },
                    "changes": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "row_id": { "type": "string" },
                                "path": { "type": "string" },
                                "op": { "type": "string", "enum": ["set", "unset"] },
                                "value": {}
                            }
                        }
                    }
                },
                "required": ["changes"],
                "additionalProperties": false
            }),
        });
        tools
    }

    fn call_tool(&self, name: &str, arguments: &Value) -> Result<McpToolCallResult, McpToolError> {
        match name {
            "settings_find" => {
                let query = arguments
                    .get("query")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let this_config = Arc::clone(&self.config);
                let this_secrets = Arc::clone(&self.secrets);
                let this_events = Arc::clone(&self.events);
                let inner = Arc::clone(&self.inner);
                let result = block_on_daemon(async move {
                    let provider = SettingsToolsOverlayProvider {
                        inner,
                        config: this_config,
                        secrets: this_secrets,
                        events: this_events,
                    };
                    provider.run_find(query.as_deref()).await
                })?;
                Ok(McpToolCallResult::read(result))
            }
            "settings_open" => {
                let row_id = arguments
                    .get("row_id")
                    .or_else(|| arguments.get("rowId"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| McpToolError::invalid_params("settings_open requires row_id"))?;
                let payload = json!({ "row_id": row_id });
                if let Ok(guard) = self.events.read() {
                    if let Some(bus) = guard.as_ref() {
                        bus.emit(SETTINGS_OPEN_EVENT, payload.clone());
                    }
                }
                Ok(McpToolCallResult::write(json!({ "opened": true, "row_id": row_id })))
            }
            "settings_change" => {
                let req: SettingsChangeRequest = serde_json::from_value(arguments.clone())
                    .map_err(|err| McpToolError::invalid_params(format!("invalid settings_change payload: {err}")))?;
                let this_config = Arc::clone(&self.config);
                let this_secrets = Arc::clone(&self.secrets);
                let this_events = Arc::clone(&self.events);
                let inner = Arc::clone(&self.inner);
                let result = block_on_daemon(async move {
                    let provider = SettingsToolsOverlayProvider {
                        inner,
                        config: this_config,
                        secrets: this_secrets,
                        events: this_events,
                    };
                    provider.run_change(req).await
                })?;
                let out = serde_json::to_value(result).map_err(|e| McpToolError::internal(e.to_string()))?;
                Ok(McpToolCallResult::write(out))
            }
            _ => self.inner.call_tool(name, arguments),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    struct EmptyProvider;
    impl ToolProvider for EmptyProvider {
        fn list_tools(&self) -> Vec<McpToolDefinition> {
            vec![]
        }
        fn call_tool(&self, _name: &str, _arguments: &Value) -> Result<McpToolCallResult, McpToolError> {
            Err(McpToolError::internal("not found"))
        }
    }

    fn temp_store(label: &str) -> (PathBuf, Arc<ConfigStore>) {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("flint-v2-cfg-{label}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("config").join("app.json");
        (dir, Arc::new(ConfigStore::new(path)))
    }

    #[tokio::test]
    async fn patch_config_rolls_back_atomically_and_checks_revision() {
        let (dir, store) = temp_store("patch");
        let events = DaemonEventBus::new(16);

        let rev0 = store.revision().await;
        let ok = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: Some(rev0),
                    ops: vec![
                        ConfigPatchOp {
                            path: "ai.max_rounds".into(),
                            op: ConfigPatchKind::Set,
                            value: Some(json!(200)),
                        },
                        ConfigPatchOp {
                            path: "ai.subagent_max_concurrency".into(),
                            op: ConfigPatchKind::Set,
                            value: Some(json!(8)),
                        },
                    ],
                },
                &events,
            )
            .await
            .expect("valid atomic patch");
        assert_eq!(ok.revision, rev0 + 1);

        // One invalid op rejects the ENTIRE batch — no partial write to ai.max_rounds.
        let err = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: Some(ok.revision),
                    ops: vec![
                        ConfigPatchOp {
                            path: "ai.max_rounds".into(),
                            op: ConfigPatchKind::Set,
                            value: Some(json!(300)),
                        },
                        ConfigPatchOp {
                            path: "ai.subagent_max_concurrency".into(),
                            op: ConfigPatchKind::Set,
                            value: Some(json!(99)),
                        },
                    ],
                },
                &events,
            )
            .await
            .expect_err("out-of-range op must abort batch");
        assert_eq!(err[0].path, "ai.subagent_max_concurrency");
        assert_eq!(err[0].code, "out_of_range");
        assert_eq!(store.get_path(Some("ai.max_rounds")).await.unwrap(), json!(200));

        // Stale revision conflict rejects without mutating.
        let conflict = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: Some(rev0),
                    ops: vec![ConfigPatchOp {
                        path: "ai.max_rounds".into(),
                        op: ConfigPatchKind::Set,
                        value: Some(json!(150)),
                    }],
                },
                &events,
            )
            .await
            .expect_err("stale revision must conflict");
        assert_eq!(conflict[0].code, "revision_conflict");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn health_report_detects_corrupted_disk_json_without_overwriting() {
        let (dir, store) = temp_store("health");
        fs::create_dir_all(store.path().parent().unwrap()).unwrap();
        let corrupt = "{\n  \"ai\": invalid\n}";
        fs::write(store.path(), corrupt).unwrap();
        let _ = store.reload().await;

        let report = store.health_report().await;
        assert!(report.disk_file.exists);
        assert!(report.disk_file.readable);
        assert!(!report.disk_file.parse_ok);
        assert_eq!(report.disk_file.line, Some(2));
        assert!(!report.runtime_schema.ok);
        assert!(!report.runtime_schema.errors.is_empty());
        // Must NEVER overwrite the corrupted file on disk.
        assert_eq!(fs::read_to_string(store.path()).unwrap(), corrupt);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn secret_store_reports_honest_protected_file_storage() {
        let (dir, store) = temp_store("secrets");
        let secrets = SettingsSecretStore::from_config_store(Arc::clone(&store));
        let before = secrets.status("decision_model").await;
        assert_eq!(before.state, SecretState::NotConfigured);
        assert_eq!(before.storage, SecretStorage::ProtectedFile);

        let after = secrets.set("decision_model", "sk-test-123").await.unwrap();
        assert_eq!(after.state, SecretState::Configured);
        assert_eq!(after.storage, SecretStorage::ProtectedFile);
        // Must write to the real credentials.json, never an isolated settings_v2.json.
        assert!(!dir.join("config").join("secrets").join("settings_v2.json").exists());
        assert!(secrets.credentials_file_path().is_file());

        // proxy_auth writes to app.json ai.proxy.{username,password}
        let proxy_set = secrets
            .set("proxy_auth", r#"{"username":"alice","password":"pw"}"#)
            .await
            .unwrap();
        assert_eq!(proxy_set.state, SecretState::Configured);
        assert_eq!(store.get_path(Some("ai.proxy.username")).await.unwrap(), json!("alice"));
        assert_eq!(store.get_path(Some("ai.proxy.password")).await.unwrap(), json!("pw"));
        let _ = secrets.clear("proxy_auth").await.unwrap();
        assert_eq!(secrets.status("proxy_auth").await.state, SecretState::NotConfigured);

        // [REDACTED] must be rejected and unknown keys must error loudly.
        assert!(secrets.set("decision_model", "[REDACTED]").await.is_err());
        assert!(secrets.set("unknown_key", "val").await.is_err());

        let cleared = secrets.clear("decision_model").await.unwrap();
        assert_eq!(cleared.state, SecretState::NotConfigured);
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn patch_atomic_distinguishes_null_from_unset_blocks_redacted_and_validates_domain() {
        let (dir, store) = temp_store("patch-semantics");
        let events = DaemonEventBus::new(16);

        // 1. Set explicit null => unlimited (effective value stays null).
        let r1 = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: None,
                    ops: vec![ConfigPatchOp {
                        path: "ai.stream_ttft_timeout_secs".into(),
                        op: ConfigPatchKind::Set,
                        value: Some(Value::Null),
                    }],
                },
                &events,
            )
            .await
            .expect("explicit null allowed for nullable timeout");
        assert_eq!(r1.effective_values["ai.stream_ttft_timeout_secs"], Value::Null);
        assert_eq!(store.get_path(Some("ai.stream_ttft_timeout_secs")).await.unwrap(), Value::Null);

        // 2. Unset => restore default (effective value reports canonical default 600).
        let r2 = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: Some(r1.revision),
                    ops: vec![ConfigPatchOp {
                        path: "ai.stream_ttft_timeout_secs".into(),
                        op: ConfigPatchKind::Unset,
                        value: None,
                    }],
                },
                &events,
            )
            .await
            .expect("unset restores default");
        assert_eq!(r2.effective_values["ai.stream_ttft_timeout_secs"], json!(600));

        // 3. Reject [REDACTED] overwrite on live secrets.
        store.set_path("ai.proxy.password", json!("real-pass"), &events).await.unwrap();
        let redacted_err = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: None,
                    ops: vec![ConfigPatchOp {
                        path: "ai.proxy.password".into(),
                        op: ConfigPatchKind::Set,
                        value: Some(json!("[REDACTED]")),
                    }],
                },
                &events,
            )
            .await
            .expect_err("redacted placeholder must be rejected");
        assert_eq!(redacted_err[0].code, "redacted_overwrite");
        assert_eq!(store.get_path(Some("ai.proxy.password")).await.unwrap(), json!("real-pass"));

        // 4. Reject invalid ai.models / ai.compaction domain writes.
        let compaction_err = store
            .patch_atomic(
                ConfigPatchRequest {
                    expected_revision: None,
                    ops: vec![ConfigPatchOp {
                        path: "ai.compaction".into(),
                        op: ConfigPatchKind::Set,
                        value: Some(json!("not-an-object")),
                    }],
                },
                &events,
            )
            .await
            .expect_err("invalid compaction must be rejected");
        assert_eq!(compaction_err[0].code, "domain_validation_failed");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn settings_mcp_tools_enforce_permissions_and_emit_open_event() {
        let (dir, store) = temp_store("mcp");
        let bus = DaemonEventBus::new(16);
        let mut rx = bus.subscribe();
        let provider = SettingsToolsOverlayProvider::new(
            Arc::new(EmptyProvider),
            Arc::clone(&store),
            Arc::new(StdRwLock::new(Some(bus))),
        );

        let names: Vec<_> = provider.list_tools().into_iter().map(|t| t.name).collect();
        assert!(names.contains(&"settings_find".to_string()));
        assert!(names.contains(&"settings_open".to_string()));
        assert!(names.contains(&"settings_change".to_string()));

        // settings_find never leaks secret plaintext.
        provider.secrets.set("decision_model", "top-secret-value").await.unwrap();
        let found = provider.run_find(Some("decision")).await;
        assert!(!found.to_string().contains("top-secret-value"));
        assert!(found.to_string().contains("configured"));

        // settings_open emits flint://settings-open.
        let open_res = provider.call_tool("settings_open", &json!({ "row_id": "stream-timeouts" })).unwrap();
        assert_eq!(open_res.value["opened"], json!(true));
        let ev = rx.try_recv().expect("expected open event");
        assert_eq!(ev.event, SETTINGS_OPEN_EVENT);
        assert_eq!(ev.payload["row_id"], json!("stream-timeouts"));

        // settings_change enforces confirm, open_only, and applies safe changes atomically.
        let resp = provider
            .run_change(SettingsChangeRequest {
                expected_revision: None,
                changes: vec![
                    openbitfun_config_contracts::settings_v2::SettingsChangeItem {
                        row_id: Some("execution-budget".into()),
                        path: None,
                        op: ConfigPatchKind::Set,
                        value: Some(json!(220)),
                    },
                    openbitfun_config_contracts::settings_v2::SettingsChangeItem {
                        row_id: Some("permissions.mode".into()),
                        path: None,
                        op: ConfigPatchKind::Set,
                        value: Some(json!("full_access")),
                    },
                    openbitfun_config_contracts::settings_v2::SettingsChangeItem {
                        row_id: Some("permissions.decisionKey".into()),
                        path: None,
                        op: ConfigPatchKind::Set,
                        value: Some(json!("sk-nope")),
                    },
                ],
            })
            .await;
        assert_eq!(resp.results.len(), 1);
        assert_eq!(resp.results[0].previous_value, Some(json!(128)));
        assert_eq!(resp.results[0].new_value, Some(json!(220)));
        assert_eq!(resp.needs_confirmation.len(), 1);
        assert_eq!(resp.needs_confirmation[0].row_id, "permissions.mode");
        assert_eq!(resp.redirect_to_open.len(), 1);
        assert_eq!(resp.redirect_to_open[0].row_id, "permissions.decisionKey");
        assert!(resp.errors.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
