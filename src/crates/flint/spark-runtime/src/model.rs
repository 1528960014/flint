//! Spark types — data model and permissions (V2: ESM UI + Node Worker).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// ESM dependency for Import Map (browser UI).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EsmDep {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// NPM dependency for Worker (package.json).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NpmDep {
    pub name: String,
    pub version: String,
}

/// Spark source: UI layer (browser) + Worker layer (Node.js).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SparkSource {
    pub html: String,
    pub css: String,
    /// ESM module code running in the browser.
    #[serde(rename = "ui_js")]
    pub ui_js: String,
    #[serde(default, rename = "esm_dependencies")]
    pub esm_dependencies: Vec<EsmDep>,
    /// Node.js Worker logic (source/worker.js).
    #[serde(rename = "worker_js")]
    pub worker_js: String,
    #[serde(default, rename = "npm_dependencies")]
    pub npm_dependencies: Vec<NpmDep>,
}

/// Permissions manifest (resolved to policy for JS Worker).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparkPermissions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fs: Option<FsPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell: Option<ShellPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net: Option<NetPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<NodePermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai: Option<AiPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notifications: Option<NotificationPermissions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<HostPermissions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub db: Option<bool>,
    #[serde(
        default,
        rename = "flint.items",
        alias = "flint_items",
        skip_serializing_if = "Option::is_none"
    )]
    pub flint_items: Option<bool>,
    #[serde(
        default,
        rename = "flint.workspace",
        alias = "flint_workspace",
        skip_serializing_if = "Option::is_none"
    )]
    pub flint_workspace: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schedule: Option<bool>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsPermissions {
    /// Path scopes: "{appdata}", "{workspace}", "{home}", or absolute paths.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShellPermissions {
    /// Command allowlist (e.g. ["git", "ffmpeg"]). Empty = all forbidden.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NetPermissions {
    /// Domain allowlist. "*" = all.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow: Option<Vec<String>>,
}

/// Node.js Worker permissions (memory, timeout).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodePermissions {
    #[serde(default = "default_node_enabled")]
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_memory_mb: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

fn default_node_enabled() -> bool {
    true
}

/// AI permissions — controls access to the host application's AI client.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiPermissions {
    /// Whether AI access is enabled for this Spark.
    #[serde(default)]
    pub enabled: bool,
    /// Allowed model references (e.g. ["primary", "fast"] or specific model ids).
    /// Empty or absent means only "primary" is allowed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_models: Option<Vec<String>>,
    /// Maximum output tokens per single request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens_per_request: Option<u32>,
    /// Maximum number of AI requests per minute (per app).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_per_minute: Option<u32>,
}

/// Full agent-run permissions for MiniApps.
///
/// Unlike `AiPermissions` (raw single-call LLM access), this grants the Spark the
/// ability to run complete host agent turns (agent loop with tools such as
/// WebSearch/WebFetch and skills) through the host agent bridge.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentPermissions {
    /// Whether full agent-run access is enabled for this Spark.
    #[serde(default)]
    pub enabled: bool,
    /// Maximum number of agent runs per minute (per app). 0 / absent = unlimited.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_per_minute: Option<u32>,
}

/// Host notification permissions for MiniApps.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationPermissions {
    #[serde(default)]
    pub system: bool,
}

/// Trusted-host UI capabilities. Marketplace MiniApps default-deny every
/// capability in this group when the field is absent.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostPermissions {
    #[serde(default)]
    pub dialog: bool,
    #[serde(default)]
    pub clipboard_read: bool,
    #[serde(default)]
    pub clipboard_write: bool,
    #[serde(default)]
    pub open_external: bool,
    #[serde(default)]
    pub reveal_in_folder: bool,
    #[serde(default)]
    pub deck_render: bool,
    #[serde(default)]
    pub chat_composer: bool,
    #[serde(default)]
    pub system_info: bool,
}

/// Per-locale overrides for user-facing strings (gallery name / description / tags).
///
/// Lives optionally in `meta.json` as `i18n.locales[<locale-id>]`. Whichever fields are
/// present override the top-level `name`/`description`/`tags`; missing fields fall back
/// to the top-level value (which itself acts as the default / fallback locale).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparkLocaleStrings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

/// Spark i18n bundle.
///
/// Map key is a locale id (e.g. `"zh-CN"`, `"en-US"`). The frontend picks the best
/// match using `currentLanguage → "en-US" → "zh-CN" → top-level name/description`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparkI18n {
    #[serde(default)]
    pub locales: HashMap<String, SparkLocaleStrings>,
}

/// AI context for iteration (stored in meta, not in compiled HTML).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SparkAiContext {
    pub original_prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    #[serde(default)]
    pub iteration_history: Vec<String>,
}

/// Runtime lifecycle state persisted in meta.json.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct SparkRuntimeState {
    /// Revision used for UI / source lifecycle changes.
    pub source_revision: String,
    /// Stable hash of the persisted Spark content, excluding version/runtime metadata.
    ///
    /// Direct file edits leave this value unchanged until the Spark is finalized,
    /// which lets the lifecycle distinguish a real content update from a recompile.
    pub content_hash: String,
    /// Revision derived from npm dependencies.
    pub deps_revision: String,
    /// Dependencies changed and need install before reliable worker startup.
    pub deps_dirty: bool,
    /// Worker should be restarted on next runtime use.
    pub worker_restart_required: bool,
    /// UI assets should be recompiled before next render.
    pub ui_recompile_required: bool,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SparkRuntimeProfile {
    #[default]
    Compatibility,
    MarketStrict,
}

/// Supported Spark 3.0 host surfaces declared by a Spark manifest.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SparkSurfaceKind {
    Stage,
    Tile,
    Pip,
    Island,
    SidebarWidget,
    Command,
}

/// Declarative command exposed by a Spark to the host Command / Global Search palette.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SparkCommandSpec {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Action name delivered to the Spark bridge when triggered.
    pub action: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<SparkSurfaceKind>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
}

/// Tool schema exposed by a Spark for bidirectional AI agent control (`agent_tools`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SparkAgentToolSpec {
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parameters: Option<serde_json::Value>,
}

/// Spark 3.0 multi-surface & capability manifest (100% optional for backward compatibility).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SparkSurfaceManifest {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub surfaces: Vec<SparkSurfaceKind>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<SparkCommandSpec>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent_tools: Vec<SparkAgentToolSpec>,
    /// Keep Spark alive in a hidden audio host slot when switching scenes.
    #[serde(default, skip_serializing_if = "is_false")]
    pub background_audio: bool,
    /// Allow embedding a controlled native child WebView / PiP media viewport.
    #[serde(default, skip_serializing_if = "is_false")]
    pub media_webview: bool,
    /// Optional domain allowlist for `media_webview` / PiP external URLs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub media_domains: Vec<String>,
}

const MAX_SPARK_COMMANDS: usize = 32;
const MAX_SPARK_AGENT_TOOLS: usize = 32;
const MAX_SPARK_MEDIA_DOMAINS: usize = 64;
const MAX_SPARK_TOOL_NAME_CHARS: usize = 64;

impl SparkSurfaceManifest {
    /// Validate declarative surface manifest bounds and identifiers.
    pub fn validate(&self) -> Result<(), String> {
        if self.commands.len() > MAX_SPARK_COMMANDS {
            return Err(format!(
                "spark_surfaces.commands exceeds max count ({MAX_SPARK_COMMANDS})"
            ));
        }
        let mut seen_cmd_ids = std::collections::HashSet::new();
        for cmd in &self.commands {
            let id = cmd.id.trim();
            if id.is_empty() || id.chars().count() > 64 {
                return Err("spark_surfaces.commands[].id must be 1..=64 chars".to_string());
            }
            if !seen_cmd_ids.insert(id.to_string()) {
                return Err(format!("duplicate spark_surfaces command id: '{id}'"));
            }
            if cmd.title.trim().is_empty() || cmd.title.chars().count() > 120 {
                return Err(format!(
                    "spark_surfaces.commands['{id}'].title must be 1..=120 chars"
                ));
            }
            if cmd.action.trim().is_empty()
                || cmd.action.chars().count() > MAX_SPARK_TOOL_NAME_CHARS
            {
                return Err(format!(
                    "spark_surfaces.commands['{id}'].action must be 1..={MAX_SPARK_TOOL_NAME_CHARS} chars"
                ));
            }
        }

        if self.agent_tools.len() > MAX_SPARK_AGENT_TOOLS {
            return Err(format!(
                "spark_surfaces.agent_tools exceeds max count ({MAX_SPARK_AGENT_TOOLS})"
            ));
        }
        let mut seen_tools = std::collections::HashSet::new();
        for tool in &self.agent_tools {
            let name = tool.name.trim();
            if name.is_empty()
                || name.chars().count() > MAX_SPARK_TOOL_NAME_CHARS
                || !name
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | ':'))
            {
                return Err(format!(
                    "invalid spark_surfaces.agent_tools[].name: '{name}'"
                ));
            }
            if !seen_tools.insert(name.to_string()) {
                return Err(format!(
                    "duplicate spark_surfaces agent_tool name: '{name}'"
                ));
            }
            if tool.description.trim().is_empty() || tool.description.chars().count() > 500 {
                return Err(format!(
                    "spark_surfaces.agent_tools['{name}'].description must be 1..=500 chars"
                ));
            }
        }

        if self.media_domains.len() > MAX_SPARK_MEDIA_DOMAINS {
            return Err(format!(
                "spark_surfaces.media_domains exceeds max count ({MAX_SPARK_MEDIA_DOMAINS})"
            ));
        }
        for domain in &self.media_domains {
            let trimmed = domain.trim();
            if trimmed.is_empty()
                || trimmed.len() > 253
                || trimmed.contains("://")
                || trimmed.contains('/')
                || trimmed
                    .chars()
                    .any(|ch| ch.is_whitespace() || ch.is_control())
            {
                return Err(format!(
                    "invalid spark_surfaces.media_domains entry: '{domain}'"
                ));
            }
        }
        Ok(())
    }

    /// Check whether `host` is permitted for `media_webview` / external PiP.
    pub fn is_media_domain_allowed(&self, host: &str) -> bool {
        if !self.media_webview {
            return false;
        }
        let normalized_host = host.trim().to_ascii_lowercase();
        if normalized_host.is_empty() {
            return false;
        }
        if self.media_domains.is_empty() {
            return true;
        }
        self.media_domains.iter().any(|entry| {
            let pattern = entry.trim().to_ascii_lowercase();
            if pattern == "*" {
                return true;
            }
            if let Some(suffix) = pattern.strip_prefix("*.") {
                normalized_host == suffix || normalized_host.ends_with(&format!(".{suffix}"))
            } else {
                normalized_host == pattern || normalized_host.ends_with(&format!(".{pattern}"))
            }
        })
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Full Spark entity (in-memory / API).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Spark {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub version: u32,
    pub created_at: i64,
    pub updated_at: i64,

    pub source: SparkSource,
    /// Assembled HTML with Import Map + Runtime Adapter (generated by compiler).
    pub compiled_html: String,

    #[serde(default)]
    pub permissions: SparkPermissions,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_context: Option<SparkAiContext>,

    #[serde(default)]
    pub runtime: SparkRuntimeState,

    #[serde(default)]
    pub runtime_profile: SparkRuntimeProfile,

    /// Optional per-locale overrides for `name` / `description` / `tags`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n: Option<SparkI18n>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chrome: Option<crate::chrome::SparkChrome>,
    /// User-chosen display name. Wins over `name` and every `i18n` locale name.
    ///
    /// Personalization only: excluded from the content hash, never bumps the
    /// version, and survives builtin reseeds and rollbacks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Optional Spark 3.0 multi-surface and extended capability manifest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spark_surfaces: Option<SparkSurfaceManifest>,
}

/// Spark metadata only (for list views; no source/compiled_html).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SparkMeta {
    pub id: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    pub category: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub version: u32,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub permissions: SparkPermissions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_context: Option<SparkAiContext>,
    #[serde(default)]
    pub runtime: SparkRuntimeState,
    #[serde(default)]
    pub runtime_profile: SparkRuntimeProfile,
    /// Optional per-locale overrides for `name` / `description` / `tags`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub i18n: Option<SparkI18n>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chrome: Option<crate::chrome::SparkChrome>,
    /// User-chosen display name (see [`Spark::display_name`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Optional Spark 3.0 multi-surface and extended capability manifest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spark_surfaces: Option<SparkSurfaceManifest>,
}

impl From<&Spark> for SparkMeta {
    fn from(app: &Spark) -> Self {
        Self {
            id: app.id.clone(),
            name: app.name.clone(),
            description: app.description.clone(),
            icon: app.icon.clone(),
            category: app.category.clone(),
            tags: app.tags.clone(),
            version: app.version,
            created_at: app.created_at,
            updated_at: app.updated_at,
            permissions: app.permissions.clone(),
            ai_context: app.ai_context.clone(),
            runtime: app.runtime.clone(),
            runtime_profile: app.runtime_profile,
            i18n: app.i18n.clone(),
            chrome: app.chrome.clone(),
            display_name: app.display_name.clone(),
            spark_surfaces: app.spark_surfaces.clone(),
        }
    }
}

/// Path scope for permission policy resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathScope {
    AppData,
    Workspace,
    UserSelected,
    Home,
    Custom(Vec<std::path::PathBuf>),
}

impl PathScope {
    pub fn from_manifest_value(s: &str) -> Self {
        match s {
            "{appdata}" => PathScope::AppData,
            "{workspace}" => PathScope::Workspace,
            "{user-selected}" => PathScope::UserSelected,
            "{home}" => PathScope::Home,
            _ => PathScope::Custom(vec![std::path::PathBuf::from(s)]),
        }
    }
}
