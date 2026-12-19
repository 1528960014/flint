//! Configuration contracts, prompt defaults, and runtime metadata for Flint-Freehand.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Crate version stamped into session metadata and HTTP `User-Agent`.
pub const FREEHAND_VERSION: &str = env!("CARGO_PKG_VERSION");
/// Alias for kernel consumers.
pub const KERNEL_VERSION: &str = FREEHAND_VERSION;
/// Type alias exposing the canonical kernel configuration struct.
pub type KernelConfig = FreehandConfig;

/// Canonical minimal Freehand system prompt (7 lines — kept strictly immutable across turns
/// to maximize prompt-cache hit rates).
pub const DEFAULT_SYSTEM_PROMPT: &str = "\
You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.

Tool: bash.

Your editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as {image_part} to {transcript_path}; you will see it on the next turn.

After each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.";

/// Supported native wire-protocol providers.
///
/// The active provider determines BOTH the HTTP API spoken to the model AND the native JSON
/// format stored in `transcript.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
pub enum ProviderKind {
    #[default]
    #[serde(rename = "openai-responses")]
    OpenAiResponses,
    #[serde(rename = "anthropic")]
    Anthropic,
    #[serde(rename = "openai-chat")]
    OpenAiChat,
    #[serde(rename = "gemini")]
    GeminiNative,
}

impl ProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenAiResponses => "openai-responses",
            Self::Anthropic => "anthropic",
            Self::OpenAiChat => "openai-chat",
            Self::GeminiNative => "gemini",
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::OpenAiResponses => "OpenAI Responses",
            Self::Anthropic => "Anthropic Messages",
            Self::OpenAiChat => "Chat Completions",
            Self::GeminiNative => "Gemini Native",
        }
    }

    /// How an image part is described in `{image_part}` inside `prompt.md`.
    pub fn image_part_phrase(self) -> &'static str {
        match self {
            Self::OpenAiResponses => "an input_image part",
            Self::Anthropic => "an image block",
            Self::OpenAiChat => "an image_url part",
            Self::GeminiNative => "an inlineData part",
        }
    }

    pub fn default_api_base(self) -> &'static str {
        match self {
            Self::OpenAiResponses => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com",
            Self::OpenAiChat => "",
            Self::GeminiNative => "https://generativelanguage.googleapis.com/v1beta",
        }
    }

    pub fn default_api_key_env(self) -> &'static str {
        match self {
            Self::OpenAiResponses => "OPENAI_API_KEY",
            Self::Anthropic => "ANTHROPIC_API_KEY",
            Self::OpenAiChat => "OPENAI_API_KEY",
            Self::GeminiNative => "GEMINI_API_KEY",
        }
    }

    /// Some OpenAI-compatible configurations put the full Responses endpoint in
    /// request_url or api_base rather than changing the provider selector.
    pub fn for_endpoint(self, url: &str) -> Self {
        if self == Self::OpenAiChat
            && url
                .trim()
                .split(['?', '#'])
                .next()
                .unwrap_or("")
                .trim_end_matches('/')
                .to_ascii_lowercase()
                .ends_with("/responses")
        {
            Self::OpenAiResponses
        } else {
            self
        }
    }

    /// Wire protocol of an explicitly configured catalog provider. These aliases
    /// do not select a base URL, credentials, or a subscription identity.
    pub fn from_catalog_provider(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai_responses" => Some(Self::OpenAiResponses),
            "gemini_native" => Some(Self::GeminiNative),
            "openai_chat" | "openrouter" | "nvidia" | "deepseek" | "kimi" | "moonshot" | "glm"
            | "zhipu" | "zhipuai" | "minimax" | "qwen" | "dashscope" | "alibaba" | "aliyun"
            | "siliconflow" | "silicon_flow" => Some(Self::OpenAiChat),
            _ => Self::parse_flexible(raw),
        }
    }

    /// Parse Freehand or Flint provider names (e.g. `"response"`, `"responses"`,
    /// `"openai-responses"`, `"anthropic"`, `"openai"`, `"openai-chat"`, `"gemini"`).
    pub fn parse_flexible(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai-responses" | "responses" | "response" => Some(Self::OpenAiResponses),
            "anthropic" | "claude" => Some(Self::Anthropic),
            "openai-chat" | "openai" | "chat" | "chat-completions" => Some(Self::OpenAiChat),
            "gemini" | "gemini-native" | "google" => Some(Self::GeminiNative),
            _ => None,
        }
    }
}

impl std::fmt::Display for ProviderKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Per-token USD pricing entry (supports long-context tiered pricing).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TokenRates {
    pub input: f64,
    #[serde(default)]
    pub cached_input: f64,
    #[serde(default)]
    pub cache_write: Option<f64>,
    pub output: f64,
}

impl TokenRates {
    pub const fn per_million(inp: f64, cached: f64, write: f64, out: f64) -> Self {
        Self {
            input: inp / 1_000_000.0,
            cached_input: cached / 1_000_000.0,
            cache_write: Some(write / 1_000_000.0),
            output: out / 1_000_000.0,
        }
    }

    pub fn effective_cache_write(&self) -> f64 {
        self.cache_write.unwrap_or(self.input)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelPricing {
    #[serde(flatten)]
    pub standard: TokenRates,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub long: Option<TokenRates>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub long_above: Option<u64>,
}

/// Opt-in rolling context compaction configuration (disabled by default to honor
/// Freehand's self-managed transcript philosophy).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CompactionConfig {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_tokens: Option<u64>,
    pub reserve_tokens: u64,
    pub keep_recent_tokens: u64,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub model_overrides: HashMap<String, CompactionBudgetOverride>,
}

impl Default for CompactionConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            threshold_tokens: None,
            reserve_tokens: 16_384,
            keep_recent_tokens: 20_000,
            model_overrides: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CompactionBudgetOverride {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub threshold_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserve_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_recent_tokens: Option<u64>,
}

/// Subprocess environment filtering policy for `bash` invocations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ShellEnvPolicy {
    /// `"all"` | `"core"` | `"none"`.
    pub inherit: String,
    /// Defaults to `true` so workflows work out of the box; set `false` to scrub `*KEY*/*SECRET*/*TOKEN*`.
    pub ignore_default_excludes: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_only: Vec<String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub set: HashMap<String, String>,
}

impl Default for ShellEnvPolicy {
    fn default() -> Self {
        Self {
            inherit: "all".to_string(),
            ignore_default_excludes: true,
            exclude: Vec::new(),
            include_only: Vec::new(),
            set: HashMap::new(),
        }
    }
}

/// Desktop safety gate policy for `bash` tool calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum BashPermissionPolicy {
    /// Auto-approve read-only inspection and edits to the session's own `transcript.json`;
    /// prompt the user via ACP `request_permission` for workspace mutations, network, or installs.
    #[default]
    Smart,
    /// Prompt for every `bash` command.
    AlwaysAsk,
    /// Auto-approve all `bash` commands (headless / trusted workspace / benchmark mode).
    AutoApprove,
}

impl BashPermissionPolicy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Smart => "smart",
            Self::AlwaysAsk => "always_ask",
            Self::AutoApprove => "auto_approve",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "smart" => Some(Self::Smart),
            "always_ask" | "ask" => Some(Self::AlwaysAsk),
            "auto_approve" | "auto" | "allow" => Some(Self::AutoApprove),
            _ => None,
        }
    }
}

/// OpenAI-chat reasoning echo strategy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SendReasoningMode {
    #[default]
    Auto,
    #[serde(alias = "true", alias = "on", alias = "always")]
    Always,
    #[serde(alias = "false", alias = "off", alias = "never")]
    Never,
}

/// One user-configured lifecycle hook entry.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum HookSpec {
    Command(String),
    Detailed {
        command: String,
        #[serde(default = "default_hook_timeout_s")]
        timeout_s: f64,
    },
}

fn default_hook_timeout_s() -> f64 {
    15.0
}

impl HookSpec {
    pub fn command(&self) -> &str {
        match self {
            Self::Command(cmd) => cmd.trim(),
            Self::Detailed { command, .. } => command.trim(),
        }
    }

    pub fn timeout_s(&self) -> f64 {
        match self {
            Self::Command(_) => 15.0,
            Self::Detailed { timeout_s, .. } => timeout_s.clamp(1.0, 120.0),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct HooksConfig {
    pub on_session_start: Vec<HookSpec>,
    pub pre_bash: Vec<HookSpec>,
    pub post_bash: Vec<HookSpec>,
    pub post_turn: Vec<HookSpec>,
}

/// Display labels of the selected catalog binding, frozen when the runtime applies it.
#[derive(Clone, Debug, Default)]
pub struct ModelUsageLabels {
    pub provider_name: Option<String>,
    pub channel_name: Option<String>,
    pub group: Option<String>,
    /// Stable provider-instance id, if the catalog distinguishes same-named groups.
    pub provider_instance_id: Option<String>,
}

/// Host-owned last-mile projection for catalog models. Never serialize custom body data
/// or persist the current session selection as a model default.
#[derive(Clone)]
pub struct CatalogRequestPolicy(std::sync::Arc<RequestTransform>);
type RequestTransform = dyn Fn(&mut Value, Option<&str>) -> Result<(), String> + Send + Sync;

impl CatalogRequestPolicy {
    pub fn new(
        f: impl Fn(&mut Value, Option<&str>) -> Result<(), String> + Send + Sync + 'static,
    ) -> Self {
        Self(std::sync::Arc::new(f))
    }
    pub fn apply(&self, body: &mut Value, selected: Option<&str>) -> Result<(), String> {
        (self.0)(body, selected)
    }
}
impl std::fmt::Debug for CatalogRequestPolicy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CatalogRequestPolicy")
    }
}

/// Full runtime configuration loaded from `<session>/config.json` or injected by Flint Desktop.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct FreehandConfig {
    #[serde(skip)]
    pub usage_labels: ModelUsageLabels,
    pub model: String,
    pub api_base: String,
    /// Optional explicit full endpoint URL (if set, used directly instead of appending `/responses` etc.).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_url: Option<String>,
    pub provider: ProviderKind,
    /// Environment variable name for the API key (CLI / standalone mode).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Direct API key injected at runtime by Flint Desktop's `ConfigService` (never serialized to disk!).
    #[serde(skip_serializing, default)]
    pub api_key: Option<String>,
    /// Optional custom HTTP headers (e.g. from Flint `AIModelConfig.custom_headers`).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub custom_headers: HashMap<String, String>,
    /// Skip TLS certificate verification for self-signed enterprise gateways.
    #[serde(default)]
    pub skip_ssl_verify: bool,
    /// Optional HTTP/SOCKS proxy URL injected from Flint Desktop's proxy settings (never serialized to disk!).
    #[serde(skip_serializing, default)]
    pub proxy_url: Option<String>,
    #[serde(skip_serializing, default)]
    pub proxy_username: Option<String>,
    #[serde(skip_serializing, default)]
    pub proxy_password: Option<String>,
    pub stream: bool,
    pub prompt_cache_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(skip)]
    pub catalog_request: Option<CatalogRequestPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    pub progress_updates: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    pub parallel_tool_calls: bool,
    /// Opt in to the native, bounded read_files tool.
    pub batch_read_files: bool,
    pub keep_reasoning_items: bool,
    pub compaction: CompactionConfig,
    pub workdir: PathBuf,
    pub bash_timeout_s: u64,
    pub tool_output_max_chars: usize,
    pub image_max_bytes: usize,
    pub status_line: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_per_token: Option<ModelPricing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell_environment_policy: Option<ShellEnvPolicy>,
    pub send_reasoning: SendReasoningMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_extra: Option<serde_json::Map<String, Value>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub accounts: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_budget_s: Option<f64>,
    /// Retries after transient HTTP/transport failures. Zero disables this layer;
    /// negotiating an explicitly rejected optional field does not consume it.
    pub request_max_retries: u32,
    /// Retries after a response starts but fails or has no protocol terminator.
    pub stream_max_retries: u32,
    pub unbounded_connection_retries: bool,
    /// Time (ms) without receiving response headers or the first meaningful stream
    /// event before treating the model call as hung. This is the TTFT guard: a
    /// stuck gateway, rate limit or exhausted quota fails fast here instead of
    /// blocking for the full idle budget. Before the first event, the tighter of
    /// this and `stream_idle_timeout_ms` fires (`0` falls back to idle only).
    #[serde(default = "default_stream_first_byte_timeout_ms")]
    pub stream_first_byte_timeout_ms: u64,
    pub stream_idle_timeout_ms: u64,
    /// Interval (ms) between gentle `StreamEvent::Waiting` heartbeats while the
    /// upstream stays silent (no headers, no first event, or mid-stream stall).
    /// Hosts use them to show "still waiting" instead of a frozen UI (`0` disables).
    #[serde(default = "default_stream_heartbeat_ms")]
    pub stream_heartbeat_ms: u64,
    /// Maximum time (ms) allowed while continuously assembling streamed tool-call arguments
    /// before treating the stream as wedged and retrying (`0` disables this guard).
    #[serde(default = "default_stream_tool_input_timeout_ms")]
    pub stream_tool_input_timeout_ms: u64,
    /// Optional total hard wall-clock limit (ms) for a single model stream (`None` = disabled).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_max_duration_ms: Option<u64>,
    /// Maximum number of concurrent strictly read-only tool calls executed in one wave.
    #[serde(default = "default_max_concurrent_tools")]
    pub max_concurrent_tools: usize,
    pub permission_policy: BashPermissionPolicy,
    /// Optional explicit shell executable override (otherwise auto-detected: Git Bash on Windows, bash/sh on Unix).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell_executable: Option<String>,
    /// Optional lifecycle hooks.
    #[serde(default, skip_serializing_if = "is_default_hooks")]
    pub hooks: HooksConfig,
    /// Optional host-supplied opaque metadata (e.g. assistant_id, inject_chief_context) read by Harness extensions.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub metadata: HashMap<String, String>,
}

fn default_stream_tool_input_timeout_ms() -> u64 {
    600_000
}

fn default_stream_first_byte_timeout_ms() -> u64 {
    90_000
}

fn default_stream_heartbeat_ms() -> u64 {
    25_000
}

fn default_stream_idle_timeout_ms() -> u64 {
    120_000
}

fn default_max_concurrent_tools() -> usize {
    8
}

fn is_default_hooks(h: &HooksConfig) -> bool {
    h.on_session_start.is_empty()
        && h.pre_bash.is_empty()
        && h.post_bash.is_empty()
        && h.post_turn.is_empty()
}

impl Default for FreehandConfig {
    fn default() -> Self {
        Self {
            model: "gpt-6-astra".to_string(),
            api_base: "https://api.openai.com/v1".to_string(),
            request_url: None,
            provider: ProviderKind::OpenAiResponses,
            api_key_env: Some("OPENAI_API_KEY".to_string()),
            api_key: None,
            custom_headers: HashMap::new(),
            skip_ssl_verify: false,
            proxy_url: None,
            proxy_username: None,
            proxy_password: None,
            stream: true,
            prompt_cache_key: true,
            catalog_request: None,
            reasoning_effort: Some("high".to_string()),
            reasoning_summary: Some("auto".to_string()),
            service_tier: None,
            progress_updates: false,
            max_output_tokens: None,
            parallel_tool_calls: true,
            batch_read_files: false,
            keep_reasoning_items: true,
            compaction: CompactionConfig::default(),
            workdir: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            bash_timeout_s: 120,
            tool_output_max_chars: 40_000,
            image_max_bytes: 4_000_000,
            status_line: true,
            max_turns: Some(1000),
            max_cost_usd: None,
            pricing_per_token: None,
            context_window: None,
            shell_environment_policy: None,
            send_reasoning: SendReasoningMode::Auto,
            request_extra: None,
            accounts: HashMap::new(),
            retry_budget_s: None,
            request_max_retries: 4,
            stream_max_retries: 5,
            unbounded_connection_retries: true,
            stream_first_byte_timeout_ms: default_stream_first_byte_timeout_ms(),
            stream_idle_timeout_ms: default_stream_idle_timeout_ms(),
            stream_heartbeat_ms: default_stream_heartbeat_ms(),
            stream_tool_input_timeout_ms: default_stream_tool_input_timeout_ms(),
            stream_max_duration_ms: None,
            max_concurrent_tools: default_max_concurrent_tools(),
            permission_policy: BashPermissionPolicy::Smart,
            shell_executable: None,
            hooks: HooksConfig::default(),
            usage_labels: ModelUsageLabels::default(),
            metadata: HashMap::new(),
        }
    }
}

impl FreehandConfig {
    /// Resolve the API secret for the next request: direct runtime key first, then env var.
    pub fn resolve_api_key(&self) -> Option<String> {
        if let Some(key) = self.api_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            return Some(key.to_string());
        }
        let env_name = self
            .api_key_env
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| self.provider.default_api_key_env());
        std::env::var(env_name)
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }

    /// Resolve effective deployment name with gateway prefix mapping (`accounts`).
    pub fn deployment_model(&self) -> String {
        for (prefix, account) in &self.accounts {
            if !prefix.is_empty()
                && !account.is_empty()
                && self.model.starts_with(prefix)
                && self.model.len() > prefix.len()
            {
                let stem = prefix.trim_end_matches('-');
                return format!("{stem}/{}@{account}", &self.model[prefix.len()..]);
            }
        }
        self.model.clone()
    }
}

/// Persistent session counters & accounting saved to `.state/meta.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SessionMeta {
    pub turn: u64,
    pub t0: f64,
    pub elapsed_s: f64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finish_summary: Option<String>,
    pub model_calls: u64,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub reasoning_tokens: u64,
    pub cost_usd: f64,
    pub cost_known: bool,
    pub last_context_tokens: u64,
    pub model_latency_s: f64,
    pub throttle_waits: u64,
    pub throttle_wait_s: f64,
    pub tool_calls: u64,
    pub bash_calls: u64,
    pub images: u64,
    pub restarts: u64,
    pub crashes: u64,
    pub transcript_edits: u64,
    pub transcript_sha: String,
    pub transcript_edit_pending: bool,
    pub version: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compaction_usage: Option<CompactionUsageCheckpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_model_usage: Option<ModelUsageSnapshot>,
    /// Number of oversized tool outputs truncated by the kernel output guardrail.
    #[serde(default)]
    pub tool_output_truncations: u64,
    /// Total characters trimmed by the kernel tool output guardrail.
    #[serde(default)]
    pub tool_output_chars_saved: u64,
    /// Number of loop/stagnation/oscillation advisories or circuit-breaker nudges emitted.
    #[serde(default)]
    pub loop_interventions: u64,
    /// Number of aged tool outputs folded via read-only epistemic decay on outgoing requests.
    #[serde(default)]
    pub epistemic_decay_folds: u64,
    /// 粘性 epistemic-decay 折叠截止下标（单调推进，仅在 compaction 或切分支时归零），
    /// 避免上下文在 85% 阈值附近时奇偶轮反复折叠/展开而击碎 Prompt Cache 前缀。
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub epistemic_decay_cutoff: usize,
    /// Cumulative wall-clock duration (ms) spent executing tools in this session.
    #[serde(default)]
    pub tool_latency_ms_total: u64,
    /// Number of tool executions that returned an error.
    #[serde(default)]
    pub tool_errors: u64,
}

/// In-memory per-session runtime telemetry (latency samples, per-tool breakdown, cache hit ratio).
///
/// Complements the persisted counters in [`SessionMeta`] without inflating `.state/meta.json`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ToolLatencySummary {
    pub calls: u64,
    pub errors: u64,
    pub total_ms: u64,
    pub p50_ms: u64,
    pub p95_ms: u64,
    pub max_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SessionRuntimeMetrics {
    pub cache_hit_ratio: f64,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub cache_write_tokens: u64,
    pub output_tokens: u64,
    pub tool_calls: u64,
    pub tool_errors: u64,
    pub tool_output_truncations: u64,
    pub tool_output_chars_saved: u64,
    pub epistemic_decay_folds: u64,
    pub loop_interventions: u64,
    pub tool_latency_p50_ms: u64,
    pub tool_latency_p95_ms: u64,
    pub tool_latency_max_ms: u64,
    pub per_tool: HashMap<String, ToolLatencySummary>,
}

impl SessionMeta {
    /// Prompt cache read hit ratio in `[0.0, 1.0]` (`cached_tokens / input_tokens`).
    pub fn cache_hit_ratio(&self) -> f64 {
        if self.input_tokens == 0 {
            0.0
        } else {
            (self.cached_tokens as f64 / self.input_tokens as f64).clamp(0.0, 1.0)
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageSnapshot {
    #[serde(default)]
    pub estimated: bool,
    pub leaf_id: String,
    pub turn_id: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub timestamp_ms: u64,
    pub context_window: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionUsageCheckpoint {
    pub count: usize,
    pub prefix: String,
    pub request: String,
    pub tokens: u64,
}

impl Default for SessionMeta {
    fn default() -> Self {
        Self {
            turn: 0,
            t0: unix_now_secs(),
            elapsed_s: 0.0,
            status: "idle".to_string(),
            finish_summary: None,
            model_calls: 0,
            input_tokens: 0,
            cached_tokens: 0,
            cache_write_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            cost_usd: 0.0,
            cost_known: true,
            last_context_tokens: 0,
            model_latency_s: 0.0,
            throttle_waits: 0,
            throttle_wait_s: 0.0,
            tool_calls: 0,
            bash_calls: 0,
            images: 0,
            restarts: 0,
            crashes: 0,
            transcript_edits: 0,
            transcript_sha: String::new(),
            transcript_edit_pending: false,
            version: FREEHAND_VERSION.to_string(),
            session_id: uuid::Uuid::new_v4().simple().to_string(),
            compaction_usage: None,
            last_model_usage: None,
            tool_output_truncations: 0,
            tool_output_chars_saved: 0,
            loop_interventions: 0,
            epistemic_decay_folds: 0,
            epistemic_decay_cutoff: 0,
            tool_latency_ms_total: 0,
            tool_errors: 0,
        }
    }
}

fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

/// Current UNIX timestamp in seconds (f64).
pub fn unix_now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// Build the canonical single-tool spec (`bash`) for the model.
///
/// Matches Microsoft FreeHand's exact `bash` schema with required human-readable `description`
/// (which feeds directly into Flint's `CommandToolCard` title) and model-controlled `timeout_s`.
pub fn bash_tool_specs(user: &str, shell_label: &str) -> Vec<Value> {
    vec![serde_json::json!({
        "type": "function",
        "name": "bash",
        "description": format!(
            "Run a shell command ({shell_label}) as {user} in the workdir. Returns combined stdout+stderr and the exit code; the process tree is killed after timeout_s seconds (default from config). For a job that should keep running, start it detached and log to a file, then read the log later."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "command": { "type": "string" },
                "timeout_s": {
                    "type": "integer",
                    "description": "seconds before the command is killed"
                },
                "description": {
                    "type": "string",
                    "description": "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief (about 5-10 English words, or similarly concise in the person's language): ls -> 'List files in current directory'; git status -> 'Show working tree status'; npm install -> 'Install package dependencies'. For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they do."
                }
            },
            "required": ["command", "description"],
            "additionalProperties": false
        }
    })]
}
