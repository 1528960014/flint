//! Single-source-of-truth DTOs, descriptors, health reports, secret status,
//! and AI settings tool contracts for Settings Center v2.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

/// Host-to-UI event emitted when an Agent asks the desktop shell to open Settings
/// and jump straight to a row (with a 1.2s highlight flash).
pub const SETTINGS_OPEN_EVENT: &str = "flint://settings-open";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyPolicy {
    Immediate,
    NextSession,
    RestartRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiPermission {
    Read,
    Change,
    Confirm,
    OpenOnly,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueSource {
    User,
    Default,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigValueType {
    Boolean,
    Integer,
    String,
    Secret,
}

/// Static governance template owned by `openbitfun-config-contracts`.
#[derive(Debug, Clone)]
pub struct ConfigDescriptorTemplate {
    pub path: &'static str,
    pub row_id: &'static str,
    pub label: &'static str,
    pub group: &'static str,
    pub value_type: ConfigValueType,
    pub nullable: bool,
    pub default_value: Value,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub allowed_values: &'static [&'static str],
    pub apply_policy: ApplyPolicy,
    pub ai_permission: AiPermission,
    pub secret_key: Option<&'static str>,
    pub aliases: &'static [&'static str],
}

/// Runtime descriptor returned by `describe_config`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigDescriptor {
    pub path: String,
    pub row_id: String,
    pub label: String,
    pub group: String,
    pub value_type: ConfigValueType,
    pub nullable: bool,
    pub default_value: Value,
    pub effective_value: Value,
    pub value_source: ValueSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub allowed_values: Vec<String>,
    pub apply_policy: ApplyPolicy,
    pub ai_permission: AiPermission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret_key: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigPatchKind {
    Set,
    Unset,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigPatchOp {
    pub path: String,
    #[serde(default = "default_patch_op")]
    pub op: ConfigPatchKind,
    #[serde(default)]
    pub value: Option<Value>,
}

fn default_patch_op() -> ConfigPatchKind {
    ConfigPatchKind::Set
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigPatchRequest {
    #[serde(default, alias = "expectedRevision")]
    pub expected_revision: Option<u64>,
    #[serde(default)]
    pub ops: Vec<ConfigPatchOp>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigPatchErrorItem {
    pub path: String,
    pub code: String,
    pub message: String,
}

impl ConfigPatchErrorItem {
    pub fn new(path: impl Into<String>, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            path: path.into(),
            code: code.into(),
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigPatchResponse {
    pub revision: u64,
    pub effective_values: Map<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiskFileHealth {
    pub path: String,
    pub exists: bool,
    pub readable: bool,
    pub parse_ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub column: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HealthIssue {
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RuntimeSchemaHealth {
    pub ok: bool,
    pub errors: Vec<HealthIssue>,
    pub warnings: Vec<HealthIssue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ConfigHealthReport {
    pub revision: u64,
    pub disk_file: DiskFileHealth,
    pub runtime_schema: RuntimeSchemaHealth,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretState {
    Configured,
    NotConfigured,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretStorage {
    OsKeychain,
    ProtectedFile,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecretStatus {
    pub key: String,
    pub state: SecretState,
    pub storage: SecretStorage,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsOpenPayload {
    pub row_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsFindEntry {
    pub row_id: String,
    pub path: String,
    pub label: String,
    pub group: String,
    pub effective_value: Value,
    pub apply_policy: ApplyPolicy,
    pub ai_permission: AiPermission,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<f64>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub allowed_values: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsChangeItem {
    #[serde(alias = "rowId")]
    pub row_id: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    pub value: Option<Value>,
    #[serde(default = "default_patch_op")]
    pub op: ConfigPatchKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsChangeRequest {
    #[serde(default, alias = "expectedRevision")]
    pub expected_revision: Option<u64>,
    #[serde(default)]
    pub changes: Vec<SettingsChangeItem>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsChangeItemResult {
    pub row_id: String,
    pub path: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub new_value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SettingsChangeResponse {
    pub revision: u64,
    pub results: Vec<SettingsChangeItemResult>,
    pub needs_confirmation: Vec<SettingsChangeItemResult>,
    pub redirect_to_open: Vec<SettingsChangeItemResult>,
    pub errors: Vec<ConfigPatchErrorItem>,
}

/// Authoritative descriptors shared by `describe_config`, `patch_config`,
/// `get_config_health`, and AI `settings_find`/`settings_change`.
pub fn canonical_descriptors() -> &'static [ConfigDescriptorTemplate] {
    use std::sync::OnceLock;
    static ITEMS: OnceLock<Vec<ConfigDescriptorTemplate>> = OnceLock::new();
    ITEMS.get_or_init(|| {
        vec![
            ConfigDescriptorTemplate {
                path: "ai.stream_ttft_timeout_secs",
                row_id: "stream-timeouts",
                label: "Stream first-token timeout (TTFT)",
                group: "models",
                value_type: ConfigValueType::Integer,
                nullable: true,
                default_value: json!(600),
                min: Some(5.0),
                max: Some(1800.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::NextSession,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["ttft", "first token", "首包超时", "首字节超时"],
            },
            ConfigDescriptorTemplate {
                path: "ai.stream_idle_timeout_secs",
                row_id: "models.idle",
                label: "Stream idle timeout",
                group: "models",
                value_type: ConfigValueType::Integer,
                nullable: true,
                default_value: json!(600),
                min: Some(10.0),
                max: Some(3600.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::NextSession,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["idle timeout", "空闲超时"],
            },
            ConfigDescriptorTemplate {
                path: "ai.max_rounds",
                row_id: "execution-budget",
                label: "Max reasoning rounds",
                group: "orchestration",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(128),
                min: Some(1.0),
                max: Some(500.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::NextSession,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["max rounds", "推理轮次", "执行预算"],
            },
            ConfigDescriptorTemplate {
                path: "ai.subagent_max_concurrency",
                row_id: "subagents",
                label: "Max concurrent subagents",
                group: "orchestration",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(5),
                min: Some(1.0),
                max: Some(16.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::RestartRequired,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["subagent", "子代理并发"],
            },
            ConfigDescriptorTemplate {
                path: "chief.max_concurrent_write_workers",
                row_id: "chief.maxWorkers",
                label: "Chief max concurrent write workers",
                group: "orchestration",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(4),
                min: Some(1.0),
                max: Some(32.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["write workers", "并发写"],
            },
            ConfigDescriptorTemplate {
                path: "chief.max_retry_rounds",
                row_id: "chief.maxRetries",
                label: "Chief max retry rounds",
                group: "orchestration",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(2),
                min: Some(0.0),
                max: Some(5.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["retry rounds", "重试轮次"],
            },
            ConfigDescriptorTemplate {
                path: "chief.patrol_cooldown_secs",
                row_id: "chief.cooldown",
                label: "Chief patrol cooldown (s)",
                group: "orchestration",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(300),
                min: Some(30.0),
                max: Some(86400.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["patrol cooldown", "巡检冷却"],
            },
            ConfigDescriptorTemplate {
                path: "chief.proactive_enabled",
                row_id: "chief",
                label: "Chief proactive patrol",
                group: "orchestration",
                value_type: ConfigValueType::Boolean,
                nullable: false,
                default_value: json!(false),
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["patrol", "主动巡检"],
            },
            ConfigDescriptorTemplate {
                path: "tool_permissions.policy.preset",
                row_id: "permissions.mode",
                label: "Default permission preset",
                group: "permissions",
                value_type: ConfigValueType::String,
                nullable: false,
                default_value: json!("full_access"),
                min: None,
                max: None,
                allowed_values: &["ask", "full_access"],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Confirm,
                secret_key: None,
                aliases: &["permission", "权限预设", "审批策略"],
            },
            ConfigDescriptorTemplate {
                path: "app.hooks.project_hooks_enabled",
                row_id: "permissions.projectHooks",
                label: "Allow project-level hooks",
                group: "permissions",
                value_type: ConfigValueType::Boolean,
                nullable: false,
                default_value: json!(false),
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Confirm,
                secret_key: None,
                aliases: &["project hooks", "项目级 hooks"],
            },
            ConfigDescriptorTemplate {
                path: "app.flow_chat.show_permission_mode_control",
                row_id: "permissions.showInChat",
                label: "Show permission switcher in chat input",
                group: "permissions",
                value_type: ConfigValueType::Boolean,
                nullable: false,
                default_value: json!(true),
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["permission switcher", "权限切换"],
            },
            ConfigDescriptorTemplate {
                path: "ai.proxy.enabled",
                row_id: "conn.proxyEnabled",
                label: "Enable network proxy",
                group: "connectivity",
                value_type: ConfigValueType::Boolean,
                nullable: false,
                default_value: json!(false),
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["proxy", "代理"],
            },
            ConfigDescriptorTemplate {
                path: "ai.proxy.url",
                row_id: "conn.proxyUrl",
                label: "Network proxy URL",
                group: "connectivity",
                value_type: ConfigValueType::String,
                nullable: false,
                default_value: json!(""),
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["proxy url", "代理地址"],
            },
            ConfigDescriptorTemplate {
                path: "memories.chief_vector.dimensions",
                row_id: "memory.dimensions",
                label: "Memory vector dimensions",
                group: "memory",
                value_type: ConfigValueType::Integer,
                nullable: false,
                default_value: json!(1536),
                min: Some(64.0),
                max: Some(8192.0),
                allowed_values: &[],
                apply_policy: ApplyPolicy::RestartRequired,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["vector", "dimensions", "向量维度"],
            },
            ConfigDescriptorTemplate {
                path: "app.logging.level",
                row_id: "diagnostics.level",
                label: "Log level",
                group: "diagnostics",
                value_type: ConfigValueType::String,
                nullable: false,
                default_value: json!("debug"),
                min: None,
                max: None,
                allowed_values: &["error", "warn", "info", "debug", "trace", "off"],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::Change,
                secret_key: None,
                aliases: &["log level", "日志等级"],
            },
            ConfigDescriptorTemplate {
                path: "secrets.decision_model",
                row_id: "permissions.decisionKey",
                label: "Decision model API key",
                group: "permissions",
                value_type: ConfigValueType::Secret,
                nullable: true,
                default_value: Value::Null,
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::OpenOnly,
                secret_key: Some("decision_model"),
                aliases: &["decision api key", "决策模型密钥"],
            },
            ConfigDescriptorTemplate {
                path: "secrets.proxy_auth",
                row_id: "conn.proxyAuth",
                label: "Proxy authentication credentials",
                group: "connectivity",
                value_type: ConfigValueType::Secret,
                nullable: true,
                default_value: Value::Null,
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::OpenOnly,
                secret_key: Some("proxy_auth"),
                aliases: &["proxy auth", "代理认证"],
            },
            ConfigDescriptorTemplate {
                path: "secrets.web_search",
                row_id: "tools.engine",
                label: "Web search API key",
                group: "tools",
                value_type: ConfigValueType::Secret,
                nullable: true,
                default_value: Value::Null,
                min: None,
                max: None,
                allowed_values: &[],
                apply_policy: ApplyPolicy::Immediate,
                ai_permission: AiPermission::OpenOnly,
                secret_key: Some("web_search"),
                aliases: &["web search key", "搜索密钥", "tavily", "exa"],
            },
        ]
    })
}

pub fn find_descriptor_by_path(path: &str) -> Option<&'static ConfigDescriptorTemplate> {
    canonical_descriptors().iter().find(|item| item.path == path)
}

pub fn find_descriptor_by_row_or_path(key: &str) -> Option<&'static ConfigDescriptorTemplate> {
    canonical_descriptors()
        .iter()
        .find(|item| item.row_id == key || item.path == key)
}

/// Validates a single patch operation against canonical descriptor bounds and types.
pub fn validate_patch_op(op: &ConfigPatchOp) -> Result<(), ConfigPatchErrorItem> {
    let path = op.path.trim();
    if path.is_empty() {
        return Err(ConfigPatchErrorItem::new(
            "",
            "invalid_path",
            "Config path must not be empty",
        ));
    }
    if op.op == ConfigPatchKind::Unset {
        return Ok(());
    }
    let Some(value) = op.value.as_ref() else {
        return Err(ConfigPatchErrorItem::new(
            path,
            "missing_value",
            "Set operation requires a 'value' field",
        ));
    };
    let Some(desc) = find_descriptor_by_path(path) else {
        return Ok(());
    };
    if desc.value_type == ConfigValueType::Secret {
        return Err(ConfigPatchErrorItem::new(
            path,
            "secret_not_allowed",
            "Secrets must be managed through secret_set / secret_clear RPCs",
        ));
    }
    if value.is_null() {
        if desc.nullable {
            return Ok(());
        }
        return Err(ConfigPatchErrorItem::new(
            path,
            "null_not_allowed",
            format!("'{path}' does not accept null"),
        ));
    }
    match desc.value_type {
        ConfigValueType::Boolean => {
            if !value.is_boolean() {
                return Err(ConfigPatchErrorItem::new(
                    path,
                    "invalid_type",
                    format!("'{path}' expects a boolean"),
                ));
            }
        }
        ConfigValueType::Integer => {
            let Some(num) = value.as_i64() else {
                return Err(ConfigPatchErrorItem::new(
                    path,
                    "invalid_type",
                    format!("'{path}' expects an integer"),
                ));
            };
            let n = num as f64;
            if let Some(min) = desc.min {
                if n < min {
                    return Err(ConfigPatchErrorItem::new(
                        path,
                        "out_of_range",
                        format!("'{path}' must be >= {min}"),
                    ));
                }
            }
            if let Some(max) = desc.max {
                if n > max {
                    return Err(ConfigPatchErrorItem::new(
                        path,
                        "out_of_range",
                        format!("'{path}' must be <= {max}"),
                    ));
                }
            }
        }
        ConfigValueType::String => {
            let Some(text) = value.as_str() else {
                return Err(ConfigPatchErrorItem::new(
                    path,
                    "invalid_type",
                    format!("'{path}' expects a string"),
                ));
            };
            if !desc.allowed_values.is_empty() && !desc.allowed_values.contains(&text) {
                return Err(ConfigPatchErrorItem::new(
                    path,
                    "invalid_enum",
                    format!(
                        "'{path}' must be one of: {}",
                        desc.allowed_values.join(", ")
                    ),
                ));
            }
        }
        ConfigValueType::Secret => unreachable!(),
    }
    Ok(())
}

/// Returns true when applying `value` to `path` weakens a high-risk security boundary.
pub fn is_high_risk_relaxation(path: &str, value: Option<&Value>) -> bool {
    match path {
        "tool_permissions.policy.preset" => value
            .and_then(Value::as_str)
            .is_some_and(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "full_access" | "full-access")),
        "app.hooks.project_hooks_enabled" => value.and_then(Value::as_bool) == Some(true),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_canonical_bounds_and_enums() {
        assert!(validate_patch_op(&ConfigPatchOp {
            path: "ai.subagent_max_concurrency".into(),
            op: ConfigPatchKind::Set,
            value: Some(json!(8)),
        })
        .is_ok());

        let err = validate_patch_op(&ConfigPatchOp {
            path: "ai.subagent_max_concurrency".into(),
            op: ConfigPatchKind::Set,
            value: Some(json!(32)),
        })
        .unwrap_err();
        assert_eq!(err.code, "out_of_range");
        assert_eq!(err.path, "ai.subagent_max_concurrency");

        let enum_err = validate_patch_op(&ConfigPatchOp {
            path: "app.logging.level".into(),
            op: ConfigPatchKind::Set,
            value: Some(json!("verbose")),
        })
        .unwrap_err();
        assert_eq!(enum_err.code, "invalid_enum");

        // `off` is a valid logging level, while `auto` / `auto_approve` are not valid policy presets.
        assert!(validate_patch_op(&ConfigPatchOp {
            path: "app.logging.level".into(),
            op: ConfigPatchKind::Set,
            value: Some(json!("off")),
        })
        .is_ok());
        for invalid in ["auto", "auto_approve"] {
            let preset_err = validate_patch_op(&ConfigPatchOp {
                path: "tool_permissions.policy.preset".into(),
                op: ConfigPatchKind::Set,
                value: Some(json!(invalid)),
            })
            .unwrap_err();
            assert_eq!(preset_err.code, "invalid_enum");
        }

        // Canonical defaults must match GlobalConfig / PermissionPolicyPreset defaults.
        assert_eq!(
            find_descriptor_by_path("ai.stream_ttft_timeout_secs").unwrap().default_value,
            json!(600)
        );
        assert_eq!(
            find_descriptor_by_path("ai.stream_idle_timeout_secs").unwrap().default_value,
            json!(600)
        );
        assert_eq!(
            find_descriptor_by_path("ai.subagent_max_concurrency").unwrap().default_value,
            json!(5)
        );
        assert_eq!(
            find_descriptor_by_path("tool_permissions.policy.preset").unwrap().default_value,
            json!("full_access")
        );
        assert_eq!(
            find_descriptor_by_path("app.logging.level").unwrap().default_value,
            json!("debug")
        );
    }

    #[test]
    fn detects_high_risk_relaxations() {
        assert!(is_high_risk_relaxation(
            "tool_permissions.policy.preset",
            Some(&json!("full_access"))
        ));
        assert!(!is_high_risk_relaxation(
            "tool_permissions.policy.preset",
            Some(&json!("ask"))
        ));
        assert!(is_high_risk_relaxation(
            "app.hooks.project_hooks_enabled",
            Some(&json!(true))
        ));
        assert!(!is_high_risk_relaxation(
            "app.hooks.project_hooks_enabled",
            Some(&json!(false))
        ));
    }
}
