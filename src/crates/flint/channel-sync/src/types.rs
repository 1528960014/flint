//! Wire and domain types for multi-ACP channel sync.
//!
//! The wire vocabulary mirrors the Track 4 renderer contract in
//! `src/web-ui/src/features/channel-sync/types.ts`:
//!
//! * `ChannelDraft` is the camelCase payload the renderer sends.
//! * `SyncTargetStatus`, `PreviewTargetResult` and `ApplyTargetResult` are the
//!   camelCase payloads the host returns.
//! * Secret material is wrapped in [`SecretString`], whose `Debug`, `Display`
//!   and `Serialize` output is always redacted.
//! * Text that leaves the process (preview bodies, connection results, error
//!   messages) passes through [`redact_secrets`] first.

use std::fmt;
use std::path::PathBuf;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Confidential string that never renders its contents.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretString(String);

impl SecretString {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }

    pub fn is_empty(&self) -> bool {
        self.0.trim().is_empty()
    }

    /// Masked form suitable for previews and diagnostics.
    pub fn masked(&self) -> String {
        mask_secret(&self.0)
    }
}

impl fmt::Debug for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("\u{2022}\u{2022}\u{2022}\u{2022}")
    }
}

impl fmt::Display for SecretString {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("\u{2022}\u{2022}\u{2022}\u{2022}")
    }
}

impl Serialize for SecretString {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str("\u{2022}\u{2022}\u{2022}\u{2022}")
    }
}

impl<'de> Deserialize<'de> for SecretString {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self)
    }
}

/// Masked rendering of a secret: very short secrets hide completely.
pub fn mask_secret(secret: &str) -> String {
    let secret = secret.trim();
    if secret.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = secret.chars().collect();
    if chars.len() <= 8 {
        return "\u{2022}\u{2022}\u{2022}\u{2022}".to_string();
    }
    let head: String = chars[..2].iter().collect();
    let tail: String = chars[chars.len() - 2..].iter().collect();
    format!("{head}\u{2022}\u{2022}\u{2022}\u{2022}{tail}")
}

/// Protocol family understood by every sync target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChannelProtocol {
    #[serde(rename = "openai-compatible")]
    OpenAiCompatible,
    #[serde(rename = "anthropic-compatible")]
    AnthropicCompatible,
    #[serde(rename = "deepseek")]
    Deepseek,
    #[serde(rename = "gemini")]
    Gemini,
}

impl ChannelProtocol {
    pub const ALL: [Self; 4] = [
        Self::OpenAiCompatible,
        Self::AnthropicCompatible,
        Self::Deepseek,
        Self::Gemini,
    ];

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "openai-compatible",
            Self::AnthropicCompatible => "anthropic-compatible",
            Self::Deepseek => "deepseek",
            Self::Gemini => "gemini",
        }
    }

    pub fn default_base_url(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "https://api.openai.com/v1",
            Self::AnthropicCompatible => "https://api.anthropic.com",
            Self::Deepseek => "https://api.deepseek.com/v1",
            Self::Gemini => "https://generativelanguage.googleapis.com/v1beta",
        }
    }

    /// `api` value written into the OMP models file.
    pub fn omp_api(self) -> &'static str {
        match self {
            Self::OpenAiCompatible | Self::Deepseek => "openai-completions",
            Self::AnthropicCompatible => "anthropic-messages",
            Self::Gemini => "google-generative-ai",
        }
    }

    /// npm package OpenCode must load for this wire format.
    pub fn opencode_npm(self) -> &'static str {
        match self {
            Self::OpenAiCompatible | Self::Deepseek => "@ai-sdk/openai-compatible",
            Self::AnthropicCompatible => "@ai-sdk/anthropic",
            Self::Gemini => "@ai-sdk/google",
        }
    }

    /// Provider id used by the Flint model registry.
    pub fn flint_provider(self) -> &'static str {
        match self {
            Self::OpenAiCompatible => "openai",
            Self::AnthropicCompatible => "anthropic",
            Self::Deepseek => "deepseek",
            Self::Gemini => "gemini",
        }
    }

    /// Claude Code and OMP only speak Anthropic/OpenAI natively.
    pub fn needs_openai_bridge(self) -> bool {
        matches!(self, Self::AnthropicCompatible | Self::Gemini)
    }
}

impl fmt::Display for ChannelProtocol {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_wire())
    }
}

/// External ACP client whose configuration accepts a channel definition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TargetId {
    Flint,
    Omp,
    Codex,
    Opencode,
    ClaudeCode,
}

impl TargetId {
    pub const ALL: [Self; 5] = [
        Self::Flint,
        Self::Omp,
        Self::Codex,
        Self::Opencode,
        Self::ClaudeCode,
    ];

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Flint => "flint",
            Self::Omp => "omp",
            Self::Codex => "codex",
            Self::Opencode => "opencode",
            Self::ClaudeCode => "claude-code",
        }
    }
}

impl fmt::Display for TargetId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_wire())
    }
}

/// On-disk configuration format.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SyncFormat {
    Yaml,
    Toml,
    Json,
    FlintConfig,
}

/// How a target merges the generated fragment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SyncStrategy {
    YamlMerge,
    TomlLineMerge,
    JsonDeepMerge,
    FlintConfig,
}

/// Availability reported for one target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SyncAvailability {
    Ready,
    MissingParent,
    Unreadable,
    Unsupported,
    HostUnavailable,
}

impl SyncAvailability {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::MissingParent => "missing-parent",
            Self::Unreadable => "unreadable",
            Self::Unsupported => "unsupported",
            Self::HostUnavailable => "host-unavailable",
        }
    }
}

/// Non-fatal warnings surfaced to the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfigWarning {
    ProtocolNeedsOpenaiBridge,
    CodexEnvKeyRequired,
    ClaudeProfileUsesConfigDir,
}

impl ConfigWarning {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::ProtocolNeedsOpenaiBridge => "protocol_needs_openai_bridge",
            Self::CodexEnvKeyRequired => "codex_env_key_required",
            Self::ClaudeProfileUsesConfigDir => "claude_profile_uses_config_dir",
        }
    }
}

impl fmt::Display for ConfigWarning {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_wire())
    }
}

/// Error codes shared with the renderer contract.
pub mod error_codes {
    pub const INVALID_CHANNEL: &str = "invalid_channel";
    pub const UNSUPPORTED_PROTOCOL: &str = "unsupported_protocol";
    pub const INVALID_TARGET: &str = "invalid_target";
    pub const YAML_PARSE_FAILED: &str = "yaml_parse_failed";
    pub const JSON_PARSE_FAILED: &str = "json_parse_failed";
    pub const TOML_PARSE_FAILED: &str = "toml_parse_failed";
    /// Host-only code; the renderer shows the message verbatim.
    pub const IO_ERROR: &str = "io_error";
    /// Host-only code used when a preview's models are no longer cached.
    pub const STALE_PREVIEW: &str = "stale_preview";
}

/// Structured, redaction-safe sync error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelSyncError {
    code: String,
    message: String,
}

impl ChannelSyncError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn invalid_channel(message: impl Into<String>) -> Self {
        Self::new(error_codes::INVALID_CHANNEL, message)
    }

    pub fn unsupported_protocol(message: impl Into<String>) -> Self {
        Self::new(error_codes::UNSUPPORTED_PROTOCOL, message)
    }

    pub fn invalid_target(message: impl Into<String>) -> Self {
        Self::new(error_codes::INVALID_TARGET, message)
    }

    pub fn yaml_parse_failed(message: impl Into<String>) -> Self {
        Self::new(error_codes::YAML_PARSE_FAILED, message)
    }

    pub fn json_parse_failed(message: impl Into<String>) -> Self {
        Self::new(error_codes::JSON_PARSE_FAILED, message)
    }

    pub fn toml_parse_failed(message: impl Into<String>) -> Self {
        Self::new(error_codes::TOML_PARSE_FAILED, message)
    }

    pub fn io_error(message: impl Into<String>) -> Self {
        Self::new(error_codes::IO_ERROR, message)
    }

    pub fn stale_preview() -> Self {
        Self::new(
            error_codes::STALE_PREVIEW,
            "preview is stale; generate a new preview",
        )
    }

    pub fn code(&self) -> &str {
        &self.code
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ChannelSyncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ChannelSyncError {}

/// One model advertised by `/v1/models`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
}

impl RemoteModelInfo {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            display_name: None,
            owned_by: None,
            context_window: None,
        }
    }

    /// Label used by generated files that accept a human readable name.
    pub fn label(&self) -> &str {
        self.display_name.as_deref().unwrap_or(&self.id)
    }
}

/// Everything the renderer knows about a channel before a fetch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelDraft {
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub protocol: ChannelProtocol,
    pub base_url: String,
    pub api_key: SecretString,
}

impl ChannelDraft {
    /// Stable provider id, derived from the name when the user left `id` blank.
    pub fn provider_id(&self) -> String {
        derive_provider_id(&self.name, &self.id)
    }

    pub fn normalized_base_url(&self) -> String {
        normalize_base_url(&self.base_url)
    }

    /// Local validation shared by every host command.
    pub fn validate(&self) -> Result<(), ChannelSyncError> {
        if self.name.trim().is_empty() {
            return Err(ChannelSyncError::invalid_channel(
                "channel name is required",
            ));
        }
        if !is_valid_base_url(&self.base_url) {
            return Err(ChannelSyncError::invalid_channel(
                "base URL must be an absolute http(s) URL",
            ));
        }
        if self.api_key.is_empty() || self.api_key.expose().chars().any(char::is_whitespace) {
            return Err(ChannelSyncError::invalid_channel(
                "API key is required and must not contain whitespace",
            ));
        }
        if self.base_url.chars().any(|c| c.is_whitespace()) {
            return Err(ChannelSyncError::invalid_channel(
                "base URL must not contain whitespace",
            ));
        }
        Ok(())
    }

    /// Key used by the in-memory model cache.
    ///
    /// Only connection facts participate: `flint_channel_sync_fetch_models`
    /// carries no channel identity, while preview/apply do, and both must hit
    /// the same cache entry for the same connection.
    pub fn cache_key(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.protocol.as_wire().as_bytes());
        hasher.update(b"\n");
        hasher.update(self.normalized_base_url().as_bytes());
        hasher.update(b"\n");
        hasher.update(self.api_key.expose().as_bytes());
        hex::encode(hasher.finalize())
    }

    /// Connection-only draft used by the flat fetch/test payloads.
    pub fn probe(
        protocol: ChannelProtocol,
        base_url: impl Into<String>,
        api_key: SecretString,
    ) -> Self {
        Self {
            id: "probe".to_string(),
            name: "probe".to_string(),
            protocol,
            base_url: base_url.into(),
            api_key,
        }
    }
}

/// Full channel definition: draft fields plus fetched models and target choice.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelDefinition {
    #[serde(flatten)]
    pub draft: ChannelDraft,
    #[serde(default)]
    pub models: Vec<RemoteModelInfo>,
    #[serde(default)]
    pub targets: Vec<TargetId>,
}

impl ChannelDefinition {
    pub fn validate(&self) -> Result<(), ChannelSyncError> {
        self.draft.validate()?;
        if self.models.is_empty() {
            return Err(ChannelSyncError::invalid_channel(
                "select at least one model",
            ));
        }
        if self.targets.is_empty() {
            return Err(ChannelSyncError::invalid_target(
                "select at least one sync target",
            ));
        }
        Ok(())
    }
}

/// Request for `flint_channel_sync_list_targets`.
///
/// The renderer sends `{}`; a channel is only needed to resolve per-provider
/// paths (Claude Code), so it is optional on the wire.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTargetsRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<ChannelDraft>,
}

/// Response body of `flint_channel_sync_list_targets`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListTargetsResponse {
    pub targets: Vec<SyncTargetStatus>,
}

/// Flat request for `flint_channel_sync_fetch_models`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchModelsRequest {
    pub protocol: ChannelProtocol,
    pub base_url: String,
    pub api_key: SecretString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

impl FetchModelsRequest {
    pub fn channel_draft(&self) -> ChannelDraft {
        ChannelDraft::probe(self.protocol, self.base_url.clone(), self.api_key.clone())
    }
}

/// Response body of `flint_channel_sync_fetch_models`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchModelsResponse {
    pub models: Vec<RemoteModelInfo>,
}

/// Flat request for `flint_channel_sync_test_connection`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestConnectionRequest {
    pub protocol: ChannelProtocol,
    pub base_url: String,
    pub api_key: SecretString,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

impl TestConnectionRequest {
    pub fn channel_draft(&self) -> ChannelDraft {
        ChannelDraft::probe(self.protocol, self.base_url.clone(), self.api_key.clone())
    }
}

/// Request for `flint_channel_sync_preview`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewRequest {
    pub channel: ChannelDraft,
    #[serde(default)]
    pub selected_model_ids: Vec<String>,
    #[serde(default)]
    pub targets: Vec<TargetId>,
    /// Optional explicit model metadata; renderer normally sends ids only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<RemoteModelInfo>,
}

/// Request for `flint_channel_sync_apply`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyRequest {
    pub channel: ChannelDraft,
    #[serde(default)]
    pub selected_model_ids: Vec<String>,
    #[serde(default)]
    pub targets: Vec<TargetId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub models: Vec<RemoteModelInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_preview_hash: Option<String>,
}

/// Per-target probe result for `flint_channel_sync_list_targets`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTargetStatus {
    pub id: TargetId,
    pub file_path: Option<String>,
    pub format: SyncFormat,
    pub available: bool,
    pub availability: SyncAvailability,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// `PreviewTargetResult` as consumed by the renderer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewTargetResult {
    pub target_id: TargetId,
    pub file_path: Option<String>,
    pub format: SyncFormat,
    pub changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    pub redacted_before: String,
    pub redacted_after: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<ConfigWarning>,
}

/// Response body of `flint_channel_sync_preview`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewResponse {
    pub targets: Vec<PreviewTargetResult>,
}

/// One successfully applied target.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyTargetResult {
    pub target_id: TargetId,
    pub file_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
}

/// One target that failed during apply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyPartialFailure {
    pub target_id: TargetId,
    pub error_code: String,
    pub message: String,
}

/// Response body of `flint_channel_sync_apply`.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyResponse {
    pub applied: Vec<ApplyTargetResult>,
    pub partial_failures: Vec<ApplyPartialFailure>,
    /// Host-internal: models to register through `ConfigService`. Never serialized
    /// to the renderer because it embeds registry configuration, not a preview.
    #[serde(skip)]
    pub flint_patch: Option<FlintRegistryPatch>,
}

/// Result of the latency/connectivity probe.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl ConnectionTestResult {
    pub fn failure(
        latency_ms: u64,
        status: Option<u16>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            ok: false,
            latency_ms,
            status,
            error_code: Some(code.into()),
            message: Some(message.into()),
        }
    }
}

/// Generated file content plus the warnings that belong to it.
#[derive(Debug, Clone)]
pub struct GeneratedConfig {
    pub content: String,
    pub warnings: Vec<ConfigWarning>,
}

/// Successful apply of one target.
#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub target_id: TargetId,
    pub file_path: Option<PathBuf>,
    pub backup_path: Option<PathBuf>,
    pub changed: bool,
    pub registry: Option<FlintRegistryPatch>,
}

/// Standalone, key-free model entry emitted by [`FlintRegistryAdapter`].
///
/// Mirrors the wire fields consumed by the desktop model registry so
/// `flint-channel-sync` stays decoupled from host config contract crates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FlintModelConfigPatch {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub model_name: String,
    pub base_url: String,
    pub api_key: String,
    pub context_window: Option<u32>,
    pub enabled: bool,
    pub category: String,
    pub capabilities: Vec<String>,
    pub metadata: Option<serde_json::Value>,
}

/// Key-free registry patch for the Flint built-in provider registry.
///
/// `api_key` is intentionally empty; the desktop command injects the channel
/// secret from its own request before calling `ConfigService::add_ai_model`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintRegistryPatch {
    pub provider_id: String,
    pub channel: FlintChannelIdentity,
    pub models: Vec<FlintModelConfigPatch>,
}

/// Non-secret channel identity persisted with the Flint registry patch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintChannelIdentity {
    pub id: String,
    pub name: String,
    pub protocol: ChannelProtocol,
    pub base_url: String,
}

/// Deterministic digest binding a preview to the content it produced.
pub fn preview_hash(
    provider_id: &str,
    model_ids: &[String],
    contents: &[(TargetId, String)],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(provider_id.as_bytes());
    hasher.update(b"\n");
    for id in model_ids {
        hasher.update(id.as_bytes());
        hasher.update(b"\n");
    }
    for (target, content) in contents {
        hasher.update(target.as_wire().as_bytes());
        hasher.update(b"\x1f");
        hasher.update(content.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

/// Derive a provider id from the display name, mirroring the renderer fallback.
pub fn derive_provider_id(name: &str, explicit: &str) -> String {
    let explicit = explicit.trim();
    if !explicit.is_empty() {
        return slugify(explicit);
    }
    let slug = slugify(name);
    if !slug.is_empty() {
        return slug;
    }
    let mut hash: i32 = 0;
    for ch in name.trim().chars() {
        hash = hash
            .wrapping_shl(5)
            .wrapping_sub(hash)
            .wrapping_add(ch as i32);
    }
    let hash = (hash as i64).abs();
    format!("channel-{}", base36(hash, 6))
}

fn slugify(value: &str) -> String {
    let mut out = String::new();
    let mut previous_dash = false;
    for ch in value.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            previous_dash = false;
        } else if !previous_dash && !out.is_empty() {
            out.push('-');
            previous_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

fn base36(mut value: i64, max_len: usize) -> String {
    const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    if value <= 0 {
        return "0".to_string();
    }
    let mut buf = Vec::new();
    while value > 0 {
        buf.push(DIGITS[(value % 36) as usize]);
        value /= 36;
    }
    buf.reverse();
    let mut out: String = buf.into_iter().map(char::from).collect();
    if out.len() > max_len {
        out.truncate(max_len);
    }
    out
}

/// Trim whitespace and a single trailing slash, as the renderer does.
pub fn normalize_base_url(raw: &str) -> String {
    let mut value = raw.trim().to_string();
    while value.len() > 1 && value.ends_with('/') {
        value.pop();
    }
    value
}

/// Absolute http(s) URL with a non-empty authority.
pub fn is_valid_base_url(raw: &str) -> bool {
    let value = raw.trim();
    if value.is_empty() || value.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let rest = if let Some(rest) = value.strip_prefix("https://") {
        rest
    } else if let Some(rest) = value.strip_prefix("http://") {
        rest
    } else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    !authority.is_empty() && !authority.starts_with(':')
}

/// Mask secrets that appear in generated previews, logs and error messages.
///
/// Literal values passed in `known_secrets` are replaced first, then generic
/// credential shapes are masked. The renderer uses the same taxonomy.
pub fn redact_secrets(content: &str, known_secrets: &[&str]) -> String {
    let mut redacted = content.to_string();
    for secret in known_secrets {
        let secret = secret.trim();
        if secret.len() >= 4 {
            redacted = redacted.replace(secret, &mask_secret(secret));
        }
    }

    redacted = AUTHORIZATION_RE
        .replace_all(&redacted, |caps: &regex::Captures<'_>| {
            format!("{}\u{2022}\u{2022}\u{2022}\u{2022}", &caps[1])
        })
        .into_owned();

    redacted = KEY_VALUE_RE
        .replace_all(&redacted, |caps: &regex::Captures<'_>| {
            let value = caps.get(2).map(|m| m.as_str()).unwrap_or("");
            let trimmed = value.trim_matches('"').trim_matches('\'');
            if trimmed.is_empty() || trimmed == "$" || trimmed.contains('\u{2022}') {
                return caps[0].to_string();
            }
            format!("{}\u{2022}\u{2022}\u{2022}\u{2022}", &caps[1])
        })
        .into_owned();

    redacted = QUERY_PARAM_RE
        .replace_all(&redacted, |caps: &regex::Captures<'_>| {
            format!("{}\u{2022}\u{2022}\u{2022}\u{2022}", &caps[1])
        })
        .into_owned();

    redacted = BEARER_RE
        .replace_all(&redacted, |caps: &regex::Captures<'_>| {
            format!("{}\u{2022}\u{2022}\u{2022}\u{2022}", &caps[1])
        })
        .into_owned();

    redacted = SK_RE
        .replace_all(&redacted, "sk-\u{2022}\u{2022}\u{2022}\u{2022}")
        .into_owned();

    redacted = GHP_RE
        .replace_all(&redacted, "ghp_\u{2022}\u{2022}\u{2022}\u{2022}")
        .into_owned();

    redacted
}

static AUTHORIZATION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?:^|\n)\s*authorization\s*:\s*(?:(?:bearer|basic|token)\s+)?)\S+")
        .expect("authorization redaction regex is valid")
});

static KEY_VALUE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?i)("?(?:api[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|secret|password|authorization|experimental_bearer_token|anthropic_auth_token)"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}#&]+)"#,
    )
    .expect("key/value redaction regex is valid")
});

static QUERY_PARAM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)([?&](?:key|api_key|token|access_token)=)[^&\s]+")
        .expect("query redaction regex is valid")
});

static BEARER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((?:authorization:\s*bearer|bearer)\s+)\S+")
        .expect("bearer redaction regex is valid")
});

static SK_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(sk-[a-z0-9_-]{8,})\b").expect("sk redaction regex is valid")
});

static GHP_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(ghp_[a-z0-9]{20,})\b").expect("ghp redaction regex is valid")
});

/// Redact an HTTP client error before it becomes a user-visible message.
pub fn sanitize_external_error(message: &str) -> String {
    redact_secrets(message, &[])
}

#[cfg(test)]
mod redaction_unit_tests {
    use super::*;

    #[test]
    fn masks_authorization_and_key_value_pairs() {
        let input =
            "headers:\n  Authorization: Bearer sk-abcdef1234567890\napi_key: super-secret-value\n";
        let out = redact_secrets(input, &["super-secret-value"]);
        assert!(!out.contains("super-secret-value"));
        assert!(!out.contains("sk-abcdef1234567890"));
        assert!(out.contains("Authorization"));
        assert!(out.contains("\u{2022}\u{2022}\u{2022}\u{2022}"));
    }

    #[test]
    fn leaves_empty_values_and_placeholders_untouched() {
        let input = r#"{"api_key": ""}"#;
        assert_eq!(redact_secrets(input, &[]), input);
    }

    #[test]
    fn masks_query_parameters() {
        let out = redact_secrets("https://x.test/v1?key=abc123&model=y", &[]);
        assert!(!out.contains("abc123"));
        assert!(out.contains("model=y"));
    }

    #[test]
    fn masks_short_and_long_secrets() {
        assert_eq!(mask_secret("short"), "\u{2022}\u{2022}\u{2022}\u{2022}");
        assert_eq!(
            mask_secret("abcdefghij"),
            "ab\u{2022}\u{2022}\u{2022}\u{2022}ij"
        );
    }

    #[test]
    fn provider_ids_are_stable_slugs() {
        assert_eq!(derive_provider_id("Acme Gateway", ""), "acme-gateway");
        assert_eq!(derive_provider_id("ignored", "Explicit_ID"), "explicit-id");
        assert_eq!(derive_provider_id("!!!", ""), "channel-pa9");
    }
}
