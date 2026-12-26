//! Native wire-protocol LLM provider abstraction, error classification, HTTP/SSE helpers,
//! and unified dispatch across OpenAI Responses, Anthropic Messages, and OpenAI Chat Completions.

mod openai_compat;
pub(crate) use openai_compat::MAX_ROUTE_COOLDOWN_S;
mod replay;
pub(crate) use replay::StreamReplay;
mod transport;

pub mod anthropic;
pub mod gemini;
pub mod openai_chat;
pub mod openai_responses;

use std::collections::HashSet;
use std::sync::OnceLock;
use std::time::Duration;

use chrono::DateTime;
use futures_util::{FutureExt, Stream, StreamExt};
use regex::Regex;
use reqwest::header::HeaderMap;
use serde_json::{json, Value};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::calltrace::encode_request;
use crate::config::{FreehandConfig, ProviderKind, FREEHAND_VERSION};
use crate::pricing::TurnUsage;

/// Phase of an upstream wait reported by [`StreamEvent::Waiting`] heartbeats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StreamWaitPhase {
    /// No response headers or first semantic event yet (TTFT phase).
    FirstByte,
    /// The stream started but has been silent mid-response.
    MidStreamIdle,
    /// A tool-call argument stream has been assembling without progress.
    ToolInput,
}

impl StreamWaitPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FirstByte => "first_byte",
            Self::MidStreamIdle => "mid_stream_idle",
            Self::ToolInput => "tool_input",
        }
    }
}

/// Events emitted live while streaming a single model call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StreamEvent {
    TextDelta(String),
    ReasoningPartAdded,
    ReasoningDelta(String),
    ReasoningPartDone,
    OutputItemDone,
    /// Gentle heartbeat while the upstream stays silent for a while. Purely
    /// informational for hosts ("still waiting", not frozen); it is never
    /// journalled as reply content and never treated as protocol progress.
    Waiting {
        phase: StreamWaitPhase,
        waited_ms: u64,
    },
    Completed,
}

pub type StreamCallback<'a> = &'a mut (dyn FnMut(StreamEvent) + Send);

/// A single extracted tool invocation from a normalized provider response.
#[derive(Debug, Clone)]
pub struct ExtractedToolCall {
    pub call_id: String,
    pub name: String,
    pub arguments: String,
    /// If present, the call was malformed or truncated (e.g. cut off at `max_tokens`) and must not execute.
    pub invalid: Option<String>,
}

/// OpenAI encodes arguments as a JSON string; Anthropic and Gemini send a
/// native object. Never turn a missing, cut-off or wrong-shaped input into a
/// valid zero-argument invocation. An explicit empty object remains valid.
enum WireArguments<'a> {
    Encoded(Option<&'a Value>),
    Object(Option<&'a Value>),
}

impl ExtractedToolCall {
    fn checked(id: &str, name: &str, input: WireArguments<'_>, cut: bool) -> Self {
        let (arguments, valid) = match input {
            WireArguments::Encoded(v) => {
                let raw = v.and_then(Value::as_str).unwrap_or("");
                (
                    raw.to_owned(),
                    serde_json::from_str::<Value>(raw).is_ok_and(|v| v.is_object()),
                )
            }
            WireArguments::Object(v) => (
                v.map(Value::to_string).unwrap_or_default(),
                v.is_some_and(Value::is_object),
            ),
        };
        let invalid = if cut {
            Some("the tool call was truncated or refused; it was not run")
        } else if !valid {
            Some("missing or malformed tool arguments: expected a complete JSON object; the tool was not run")
        } else if id.trim().is_empty() {
            Some("missing tool call ID; the tool was not run")
        } else if name.trim().is_empty() {
            Some("missing tool name; the tool was not run")
        } else {
            None
        };
        Self {
            call_id: id.into(),
            name: name.into(),
            arguments,
            invalid: invalid.map(str::to_owned),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResponseStatus {
    Completed,
    Incomplete,
}

impl ResponseStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Incomplete => "incomplete",
        }
    }
}

/// Normalized response returned by every provider adapter while keeping `output` in native wire JSON.
#[derive(Debug, Clone)]
pub struct NormalizedResponse {
    pub output: Value,
    pub usage: TurnUsage,
    pub model: Option<String>,
    pub status: ResponseStatus,
    pub stop_reason: Option<String>,
    pub incomplete_details: Option<Value>,
    pub refusal: Option<Value>,
    pub input_transformations: Option<Value>,
    pub latency_s: f64,
}

/// The unmarked body for trace reconstruction and the exact bytes passed to HTTP.
pub struct OutgoingRequestInfo<'a> {
    pub body: &'a Value,
    pub items_key: &'static str,
    pub cache_points: &'a [usize],
    pub wire_bytes: &'a [u8],
}

pub type BeforeSendCallback<'a> = &'a mut (dyn FnMut(&OutgoingRequestInfo<'_>) + Send);

pub(super) fn encode_and_trace(
    ctx: &mut SendContext<'_>,
    body: &mut Value,
    items_key: &'static str,
    cache_points: &[usize],
) -> Result<Vec<u8>, ProviderError> {
    let wire_bytes = encode_request(body, items_key, cache_points)
        .map_err(|err| ProviderError::RequestEncoding(err.to_string()))?;
    (ctx.before_send)(&OutgoingRequestInfo {
        body,
        items_key,
        cache_points,
        wire_bytes: &wire_bytes,
    });
    Ok(wire_bytes)
}

/// Per-call runtime context handed from `FreehandAgent` into a provider adapter.
pub struct SendContext<'a> {
    pub cfg: &'a FreehandConfig,
    pub prompt: &'a str,
    pub items: &'a [Value],
    pub tools: &'a [Value],
    pub session_id: &'a str,
    pub api_key: Option<&'a str>,
    pub request_ends: &'a mut Vec<usize>,
    pub no_stream_options: &'a mut bool,
    /// Session-local rejected optional request fields (including service_tier).
    /// The historical public name is retained for existing SendContext literals.
    pub unsupported_reasoning_fields: &'a mut HashSet<String>,
    pub cancel: CancellationToken,
    pub before_send: BeforeSendCallback<'a>,
    pub on_stream: StreamCallback<'a>,
}

/// Low-level failure from one provider HTTP/SSE attempt.
#[derive(Debug, Clone)]
pub enum ProviderError {
    RequestEncoding(String),
    HttpStatus {
        status: u16,
        body: String,
        retry_after_s: Option<f64>,
    },
    StreamFailure {
        code: Option<String>,
        body: String,
        retry_after_s: Option<f64>,
    },
    StreamInterrupted(String),
    Network {
        message: String,
        is_connection_failure: bool,
        is_localhost_refused: bool,
        is_ssl_cert: bool,
    },
    Cancelled,
}

impl std::fmt::Display for ProviderError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HttpStatus { status, body, .. } => {
                write!(f, "HTTP {status}: {}", truncate_chars(body, 2000))
            }
            Self::StreamFailure { code, body, .. } => write!(
                f,
                "{}: {}",
                code.as_deref().unwrap_or("stream_error"),
                truncate_chars(body, 2000)
            ),
            Self::RequestEncoding(msg) => write!(f, "could not encode model request: {msg}"),
            Self::StreamInterrupted(msg) => write!(f, "{msg}"),
            Self::Network { message, .. } => write!(f, "{message}"),
            Self::Cancelled => write!(f, "cancelled"),
        }
    }
}

impl std::error::Error for ProviderError {}

fn apply_catalog_request(ctx: &SendContext<'_>, body: &mut Value) -> Result<(), ProviderError> {
    if let Some(policy) = &ctx.cfg.catalog_request {
        policy
            .apply(body, ctx.cfg.reasoning_effort.as_deref())
            .map_err(ProviderError::RequestEncoding)?;
    }
    Ok(())
}

/// High-level failed model call after retry layers conclude.
#[derive(Debug, Clone)]
pub struct ModelError {
    /// HTTP status code (`0` for transport/connection failure, `200` for in-stream failure).
    pub status: u16,
    pub body: String,
    pub code: Option<String>,
    pub retried_s: f64,
}

impl ModelError {
    pub fn new(status: u16, body: impl Into<String>) -> Self {
        let body = body.into();
        let code = extract_error_code(&body);
        Self {
            status,
            body,
            code,
            retried_s: 0.0,
        }
    }

    pub fn with_code(status: u16, code: Option<String>, body: impl Into<String>) -> Self {
        let body = body.into();
        let code = code.or_else(|| extract_error_code(&body));
        Self {
            status,
            body,
            code,
            retried_s: 0.0,
        }
    }

    /// True if this error indicates the provider rejected a model-edited `transcript.json`.
    pub fn rejects_transcript_edit(&self) -> bool {
        if self.status == 400 {
            return true;
        }
        if self.status == 422 {
            let msg = error_detail(&self.body);
            return content_schema_re().is_match(&msg) && schema_error_re().is_match(&msg);
        }
        if self.status != 200
            || !matches!(
                self.code.as_deref(),
                Some("validation_error" | "invalid_request_error")
            )
        {
            return false;
        }
        let msg = error_detail(&self.body);
        msg.to_ascii_lowercase()
            .contains("no tool call found for function call output")
            || is_unpaired_tool_error(&msg)
    }
}

impl std::fmt::Display for ModelError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.status != 0 {
            write!(f, "HTTP {}: {}", self.status, truncate_chars(&self.body, 2000))
        } else {
            write!(f, "{}", truncate_chars(&self.body, 2000))
        }
    }
}

pub const NON_RETRYABLE_CODES: &[&str] = &[
    "subscription_sharing_usage_limit_exceeded",
    "subscription_sharing_user_not_eligible",
    "subscription_sharing_unsupported_capability",
    "subscription_sharing_route_not_supported",
    "subscription_sharing_invalid_user",
    "chatpass_v2_scope_not_authorized",
    "chatpass_v2_invalid_authorization_context",
    "insufficient_quota",
    "quota_exceeded",
    "usage_limit_reached",
    "billing_hard_limit_reached",
    "INVALID_ARGUMENT",
    "UNAUTHENTICATED",
    "PERMISSION_DENIED",
    "NOT_FOUND",
    "FAILED_PRECONDITION",
    "invalid_api_key",
    "authentication_error",
    "permission_error",
    "invalid_request_error",
    "context_length_exceeded",
    "model_not_found",
    "content_policy_violation",
];

pub fn is_non_retryable_code(code: Option<&str>) -> bool {
    code.is_some_and(|c| NON_RETRYABLE_CODES.contains(&c))
}

pub fn is_unpaired_tool_error(text: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses",
        )
        .expect("valid regex")
    })
    .is_match(text)
}

pub fn is_image_input_error(body: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)input_image image_url normalization error|\binvalid_image(?:_[a-z]+)?\b|\binvalid image\b|\bimage data\b.*\b(?:invalid|valid image|decode)\b|does not support image|image_url.*not supported|multimodal.*not supported|vision.*not (?:enabled|supported)|unsupported.*(?:image|vision)",
        )
        .expect("valid regex")
    })
    .is_match(body)
}

/// Detect when an OpenAI-compatible gateway rejects one of our reasoning/thinking request fields
/// (HTTP 400/422) so the adapter can drop only that field and retry cleanly.
pub fn detect_unsupported_reasoning_field(body: &str) -> Option<&'static str> {
    openai_compat::rejected_field(body)
        .filter(|field| !matches!(*field, "service_tier" | "stream_options"))
}

fn content_schema_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:messages|input)(?:\[\d+\]|\.\d+)\.content\b").expect("valid regex")
    })
}

fn schema_error_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:missing field|invalid type|unknown variant|unknown field)\b")
            .expect("valid regex")
    })
}

/// Extract machine-readable error code (`error.code` or `error.type` or top-level `code`) from body.
pub fn extract_error_code(body: &str) -> Option<String> {
    let val: Value = serde_json::from_str(body.trim()).ok()?;
    let obj = match &val {
        Value::Array(arr) => arr.first()?.as_object()?,
        Value::Object(map) => map,
        _ => return None,
    };
    if let Some(inner) = obj.get("error").and_then(Value::as_object) {
        if let Some(c) = inner
            .get("code")
            .or_else(|| inner.get("type"))
            .and_then(Value::as_str)
        {
            return Some(c.to_string());
        }
    }
    obj.get("code")
        .or_else(|| obj.get("type"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
}

/// Extract the clearest human-readable error message from a JSON, HTML, or plain-text API error body.
pub fn error_detail(body: &str) -> String {
    let text = body.trim();
    if let Ok(mut data) = serde_json::from_str::<Value>(text) {
        if let Value::Array(arr) = data {
            if let Some(first) = arr.into_iter().next() {
                data = first;
            } else {
                data = Value::Null;
            }
        }
        if let Value::Object(map) = data {
            let inner = map.get("error").unwrap_or(&Value::Null);
            if let Some(s) = inner.as_str() {
                return innermost_error(s);
            }
            if let Some(obj) = inner.as_object() {
                for key in ["message", "detail", "error_description"] {
                    if let Some(s) = obj.get(key).and_then(Value::as_str) {
                        if !s.trim().is_empty() {
                            return innermost_error(s);
                        }
                    }
                }
            }
            for key in ["message", "detail", "error_description"] {
                if let Some(s) = map.get(key).and_then(Value::as_str) {
                    if !s.trim().is_empty() {
                        return innermost_error(s);
                    }
                }
            }
        }
    }
    static TITLE_RE: OnceLock<Regex> = OnceLock::new();
    let title_re =
        TITLE_RE.get_or_init(|| Regex::new(r"(?is)<title>(.*?)</title>").expect("valid regex"));
    if let Some(cap) = title_re.captures(text) {
        if let Some(m) = cap.get(1) {
            return truncate_chars(m.as_str().trim(), 200);
        }
    }
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("valid regex"));
    let stripped = tag_re.replace_all(text, " ");
    let collapsed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "no details".to_string()
    } else {
        truncate_chars(&collapsed, 400)
    }
}

fn innermost_error(message: &str) -> String {
    if let Some(start) = message.find('{') {
        let mut de = serde_json::Deserializer::from_str(&message[start..]).into_iter::<Value>();
        if let Some(Ok(inner)) = de.next() {
            if inner.is_object() || inner.is_array() {
                let deeper = error_detail(&inner.to_string());
                if deeper != "no details" && !deeper.starts_with('{') {
                    return deeper;
                }
            }
        }
    }
    let collapsed = message.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, 400)
}

pub fn parse_retry_after(headers: &HeaderMap) -> Option<f64> {
    if let Some(raw) = headers
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
    {
        if let Ok(secs) = raw.parse::<f64>() {
            if secs.is_finite() && secs >= 0.0 {
                return Some(secs);
            }
        } else if let Ok(dt) = DateTime::parse_from_rfc2822(raw) {
            return Some((dt.timestamp() as f64 - crate::config::unix_now_secs()).max(0.0));
        }
    }
    let ms = headers
        .get("retry-after-ms")?
        .to_str()
        .ok()?
        .trim()
        .parse::<f64>()
        .ok()?;
    (ms.is_finite() && ms >= 0.0).then_some(ms / 1000.0)
}

pub fn parse_retry_after_ms_from_body(body: &str) -> Option<f64> {
    let val: Value = serde_json::from_str(body).ok()?;
    let err = val.get("error").unwrap_or(&val);
    let ms = err.get("retry_after_ms")?.as_f64()?;
    (ms.is_finite() && ms >= 0.0).then_some(ms / 1000.0)
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let out: String = chars.by_ref().take(max_chars).collect();
    out
}

pub fn is_loopback_url(url_str: &str) -> bool {
    url::Url::parse(url_str)
        .ok()
        .is_some_and(|u| match u.host() {
            Some(url::Host::Domain(h)) => h.trim_end_matches('.').eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(ip)) => ip.is_loopback() || ip.is_unspecified(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        })
}

/// Resolve an endpoint URL cleanly whether the user configured a base URL (`https://host/v1`)
/// or a complete endpoint (`https://host/v1/responses`), with explicit `request_url` winning.
pub fn resolve_endpoint_url(
    explicit_request_url: Option<&str>,
    api_base: &str,
    suffix: &str,
) -> String {
    if let Some(req_url) = explicit_request_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return req_url.to_string();
    }
    let base = api_base.trim();
    let (path, query) = base.split_at(base.find(['?', '#']).unwrap_or(base.len()));
    let path = path.trim_end_matches('/');
    if path.to_ascii_lowercase().ends_with(suffix) {
        format!("{path}{query}")
    } else if suffix == "/v1/messages" && path.ends_with("/v1") {
        format!("{path}/messages{query}")
    } else {
        format!("{path}{suffix}{query}")
    }
}

/// Optional explicit HTTP/SOCKS proxy settings forwarded from Flint Desktop.
#[derive(Debug, Clone, Copy)]
pub struct HttpProxy<'a> {
    pub url: &'a str,
    pub username: Option<&'a str>,
    pub password: Option<&'a str>,
}

impl FreehandConfig {
    /// The same resolved URL is used for dispatch and request attribution. Callers
    /// persisting/displaying it must strip URL credentials, query and fragment.
    pub fn model_endpoint_url(&self) -> String {
        let base = if self.api_base.trim().is_empty() {
            self.provider.default_api_base()
        } else {
            &self.api_base
        };
        let explicit = self.request_url.as_deref();
        match self.provider {
            ProviderKind::OpenAiChat => resolve_endpoint_url(explicit, base, "/chat/completions"),
            ProviderKind::OpenAiResponses => resolve_endpoint_url(explicit, base, "/responses"),
            ProviderKind::Anthropic => resolve_endpoint_url(explicit, base, "/v1/messages"),
            ProviderKind::GeminiNative =>
                gemini::resolve_gemini_url(explicit, base, &self.deployment_model(), self.stream),
        }
    }

    pub(crate) fn usage_endpoint(&self) -> Option<String> {
        let mut url = url::Url::parse(&self.model_endpoint_url()).ok()?;
        if !matches!(url.scheme(), "http" | "https") {
            return None;
        }
        url.set_username("").ok()?;
        url.set_password(None).ok()?;
        url.set_query(None);
        url.set_fragment(None);
        Some(url.into())
    }

    pub fn http_proxy(&self) -> Option<HttpProxy<'_>> {
        let url = self
            .proxy_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        Some(HttpProxy {
            url,
            username: self
                .proxy_username
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
            password: self.proxy_password.as_deref(),
        })
    }
}

// Limits apply to work after the terminal event, not to the model's actual reply.
const SSE_TAIL_TIMEOUT: Duration = Duration::from_millis(200);
const SSE_TAIL_CHUNKS: usize = 16;
const SSE_TAIL_BYTES: usize = 16 * 1024;

/// Four-layer transport watchdog shared by all SSE provider streams:
/// 1. TTFT guard: time to response headers / first semantic event (distinct
///    diagnosis: stuck gateway, rate limit or exhausted quota — not a slow reply).
/// 2. Semantic progress stall guard after the stream started (keepalive `ping`
///    / empty chunks do NOT reset it).
/// 3. Continuous tool-argument assembly timeout guard (catches wedged JSON argument streams).
/// 4. Optional total hard wall-clock duration guard (prevents endless slow-drip streams).
#[derive(Debug, Clone)]
pub(crate) struct StreamWatchdog {
    started_at: tokio::time::Instant,
    last_progress_at: tokio::time::Instant,
    last_heartbeat_at: tokio::time::Instant,
    first_event_seen: bool,
    tool_input_started_at: Option<tokio::time::Instant>,
    first_byte_timeout: Option<Duration>,
    idle_timeout: Duration,
    heartbeat_interval: Option<Duration>,
    tool_input_timeout: Option<Duration>,
    max_duration: Option<Duration>,
}

impl StreamWatchdog {
    pub(crate) fn from_config(cfg: &FreehandConfig) -> Self {
        let now = tokio::time::Instant::now();
        let idle_timeout = Duration::from_millis(cfg.stream_idle_timeout_ms.max(1000));
        // `0` disables the dedicated TTFT guard and falls back to the idle budget.
        let first_byte_timeout = (cfg.stream_first_byte_timeout_ms > 0)
            .then(|| Duration::from_millis(cfg.stream_first_byte_timeout_ms.max(1000)));
        let heartbeat_interval = (cfg.stream_heartbeat_ms > 0).then(|| {
            // No 1s floor here (unlike timeouts): short cadences are legitimate
            // for tests and responsive UIs; only zero disables the heartbeat.
            Duration::from_millis(cfg.stream_heartbeat_ms.max(10))
        });
        let tool_input_timeout = (cfg.stream_tool_input_timeout_ms > 0)
            .then(|| Duration::from_millis(cfg.stream_tool_input_timeout_ms.max(1000)));
        let max_duration = cfg
            .stream_max_duration_ms
            .filter(|&ms| ms > 0)
            .map(|ms| Duration::from_millis(ms.max(1000)));
        Self {
            started_at: now,
            last_progress_at: now,
            last_heartbeat_at: now,
            first_event_seen: false,
            tool_input_started_at: None,
            first_byte_timeout,
            idle_timeout,
            heartbeat_interval,
            tool_input_timeout,
            max_duration,
        }
    }

    /// Header-wait budget for `send_http`: the earlier of the TTFT guard and the
    /// legacy idle budget (pre-first-byte, they race; the tighter one fires).
    pub(crate) fn header_wait_timeout(cfg: &FreehandConfig) -> Duration {
        let idle = Duration::from_millis(cfg.stream_idle_timeout_ms.max(1000));
        if cfg.stream_first_byte_timeout_ms > 0 {
            Duration::from_millis(cfg.stream_first_byte_timeout_ms.max(1000)).min(idle)
        } else {
            idle
        }
    }

    /// Effective no-progress budget for the current phase: pre-first-byte, the
    /// TTFT guard refines the idle budget downward (the tighter fires); after
    /// the first semantic event, only the idle budget applies.
    fn no_progress_timeout(&self) -> Duration {
        if self.first_event_seen {
            self.idle_timeout
        } else {
            self.first_byte_timeout
                .map_or(self.idle_timeout, |ttft| ttft.min(self.idle_timeout))
        }
    }

    fn current_phase(&self) -> StreamWaitPhase {
        if self.tool_input_started_at.is_some() {
            StreamWaitPhase::ToolInput
        } else if self.first_event_seen {
            StreamWaitPhase::MidStreamIdle
        } else {
            StreamWaitPhase::FirstByte
        }
    }

    /// Earliest active deadline across all timers, including the next heartbeat tick.
    pub(crate) fn next_deadline(&self) -> tokio::time::Instant {
        let mut deadline = self.last_progress_at + self.no_progress_timeout();
        if let (Some(tool_start), Some(tool_limit)) =
            (self.tool_input_started_at, self.tool_input_timeout)
        {
            deadline = deadline.min(tool_start + tool_limit);
        }
        if let Some(max_dur) = self.max_duration {
            deadline = deadline.min(self.started_at + max_dur);
        }
        if let Some(interval) = self.heartbeat_interval {
            deadline = deadline.min(self.last_heartbeat_at + interval);
        }
        deadline
    }

    /// Record meaningful content/protocol progress (resets stall and heartbeat timers).
    pub(crate) fn mark_progress(&mut self) {
        let now = tokio::time::Instant::now();
        self.first_event_seen = true;
        self.last_progress_at = now;
        self.last_heartbeat_at = now;
    }

    /// Start (or restart) the tool-call argument assembly timer for a new tool call.
    pub(crate) fn begin_tool_input(&mut self) {
        let now = tokio::time::Instant::now();
        self.first_event_seen = true;
        self.last_progress_at = now;
        self.last_heartbeat_at = now;
        self.tool_input_started_at = Some(now);
    }

    /// Record tool-call argument assembly progress (starts/keeps tool-input duration timer).
    pub(crate) fn mark_tool_input_progress(&mut self) {
        let now = tokio::time::Instant::now();
        self.first_event_seen = true;
        self.last_progress_at = now;
        self.last_heartbeat_at = now;
        self.tool_input_started_at.get_or_insert(now);
    }

    /// Mark completion of the current tool-call argument assembly phase.
    pub(crate) fn mark_tool_input_done(&mut self) {
        let now = tokio::time::Instant::now();
        self.first_event_seen = true;
        self.last_progress_at = now;
        self.last_heartbeat_at = now;
        self.tool_input_started_at = None;
    }

    /// A wait heartbeat is due when the upstream has been silent long enough.
    /// `waited_ms` counts the whole silence (since the last semantic event), not
    /// just since the previous heartbeat.
    pub(crate) fn due_heartbeat(&self) -> Option<(StreamWaitPhase, u64)> {
        let interval = self.heartbeat_interval?;
        let now = tokio::time::Instant::now();
        if now.saturating_duration_since(self.last_heartbeat_at) < interval {
            return None;
        }
        let waited_ms = now.saturating_duration_since(self.last_progress_at).as_millis() as u64;
        Some((self.current_phase(), waited_ms))
    }

    /// Consume the due heartbeat and re-arm the next tick on a steady cadence.
    pub(crate) fn mark_heartbeat_sent(&mut self) {
        if let Some(interval) = self.heartbeat_interval {
            let now = tokio::time::Instant::now();
            // Advance on a steady grid so a starved loop never stacks heartbeats.
            self.last_heartbeat_at = self
                .last_heartbeat_at
                .checked_add(interval)
                .filter(|next| *next > now)
                .unwrap_or(now);
        }
    }

    /// Return a retryable `StreamInterrupted` error if any watchdog budget is exhausted.
    pub(crate) fn check_expired(&self) -> Option<ProviderError> {
        let now = tokio::time::Instant::now();
        if let Some(max_dur) = self.max_duration {
            if now.saturating_duration_since(self.started_at) >= max_dur {
                return Some(ProviderError::StreamInterrupted(format!(
                    "stream exceeded max duration ({:.1}s)",
                    max_dur.as_secs_f64()
                )));
            }
        }
        if let (Some(tool_start), Some(tool_limit)) =
            (self.tool_input_started_at, self.tool_input_timeout)
        {
            if now.saturating_duration_since(tool_start) >= tool_limit {
                return Some(ProviderError::StreamInterrupted(format!(
                    "stream tool-input assembly timed out after {:.1}s",
                    tool_limit.as_secs_f64()
                )));
            }
        }
        let limit = self.no_progress_timeout();
        if now.saturating_duration_since(self.last_progress_at) >= limit {
            return Some(ProviderError::StreamInterrupted(if self.first_event_seen {
                format!(
                    "stream stalled without meaningful progress for {:.1}s (mid-stream idle timeout; the upstream likely dropped the connection)",
                    limit.as_secs_f64()
                )
            } else {
                format!(
                    "no response headers or first stream event within {:.1}s (first-byte timeout; the upstream gateway may be unresponsive, rate-limited, or out of quota)",
                    limit.as_secs_f64()
                )
            }));
        }
        None
    }

    /// Error returned when `tokio::time::timeout_at(self.next_deadline(), ...)` fires.
    #[cfg(test)]
    pub(crate) fn timeout_error(&self) -> ProviderError {
        self.check_expired()
            .unwrap_or_else(|| ProviderError::StreamInterrupted("stream idle timeout".to_string()))
    }
}

async fn drain_sse_tail<S, B, E>(
    body: &mut S,
    cancel: &CancellationToken,
    chunks: usize,
    mut remaining: usize,
) where
    S: Stream<Item = Result<B, E>> + Unpin,
    B: AsRef<[u8]>,
{
    let deadline = tokio::time::sleep(SSE_TAIL_TIMEOUT);
    tokio::pin!(deadline);
    for _ in 0..chunks {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return,
            _ = &mut deadline => return,
            next = body.next() => match next {
                Some(Ok(chunk)) if chunk.as_ref().len() < remaining => {
                    remaining -= chunk.as_ref().len();
                }
                _ => return,
            },
        }
    }
}

/// One active connection pool per agent. Model API keys and request headers are still
/// attached per request; only transport settings can make a client reusable.
#[derive(Default)]
pub struct ModelHttpPool {
    active: Option<(HttpClientSettings, reqwest::Client)>,
    sse_tail: Option<JoinHandle<()>>,
}

#[derive(PartialEq, Eq)]
struct HttpClientSettings {
    loopback: bool,
    skip_ssl_verify: bool,
    idle_timeout_ms: u64,
    proxy: Option<(String, Option<String>, Option<String>)>,
}

impl ModelHttpPool {
    /// A completed response is ready immediately. Drain an already-readable footer
    /// inline; otherwise give the socket a short chance to return to the pool while
    /// tool execution or the next user turn proceeds. Never queue multiple drains.
    fn finish_sse_body<S, B, E>(&mut self, mut body: S, cancel: &CancellationToken)
    where
        S: Stream<Item = Result<B, E>> + Unpin + Send + 'static,
        B: AsRef<[u8]> + Send + 'static,
        E: Send + 'static,
    {
        let mut remaining = SSE_TAIL_BYTES;
        for index in 0..SSE_TAIL_CHUNKS {
            if cancel.is_cancelled() {
                return;
            }
            match body.next().now_or_never() {
                Some(Some(Ok(chunk))) if chunk.as_ref().len() < remaining => {
                    remaining -= chunk.as_ref().len();
                }
                Some(_) => return,
                None => {
                    self.abort_sse_tail();
                    let cancel = cancel.clone();
                    self.sse_tail = Some(tokio::spawn(async move {
                        drain_sse_tail(&mut body, &cancel, SSE_TAIL_CHUNKS - index, remaining)
                            .await;
                    }));
                    return;
                }
            }
        }
    }

    fn abort_sse_tail(&mut self) {
        if let Some(task) = self.sse_tail.take() {
            task.abort();
        }
    }

    fn client(
        &mut self,
        cfg: &FreehandConfig,
        url: &str,
    ) -> Result<reqwest::Client, ProviderError> {
        let loopback = is_loopback_url(url);
        let proxy = if loopback { None } else { cfg.http_proxy() };
        let settings = HttpClientSettings {
            loopback,
            skip_ssl_verify: cfg.skip_ssl_verify,
            idle_timeout_ms: cfg.stream_idle_timeout_ms.max(1000),
            proxy: proxy.map(|p| {
                (
                    p.url.to_owned(),
                    p.username.map(str::to_owned),
                    p.password.map(str::to_owned),
                )
            }),
        };
        if let Some((active, client)) = &self.active {
            if *active == settings {
                return Ok(client.clone());
            }
        }
        // Drop connections with stale transport settings, even if the replacement fails.
        self.abort_sse_tail();
        self.active = None;
        let client = build_http_client(
            settings.skip_ssl_verify,
            settings.idle_timeout_ms,
            url,
            proxy,
        )?;
        self.active = Some((settings, client.clone()));
        Ok(client)
    }
}

impl Drop for ModelHttpPool {
    fn drop(&mut self) {
        self.abort_sse_tail();
    }
}

// Keep pooled idle sockets shorter than typical NAT / API gateway idle cutoffs (30-60s)
// so desktop pauses between turns don't reuse a silently half-closed TCP connection.
const MODEL_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(35);
const MODEL_POOL_MAX_IDLE_PER_HOST: usize = 2;
const MODEL_TCP_KEEPALIVE: Duration = Duration::from_secs(15);

/// Build a `reqwest::Client` using Flint's ring TLS provider, respecting loopback no-proxy,
/// Flint's optional configured proxy, and optional self-signed TLS bypass.
pub fn build_http_client(
    skip_ssl_verify: bool,
    idle_timeout_ms: u64,
    target_url: &str,
    proxy: Option<HttpProxy<'_>>,
) -> Result<reqwest::Client, ProviderError> {
    flint_host_paths::ensure_ring_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .user_agent(format!("flint-freehand/{FREEHAND_VERSION}"))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_millis(idle_timeout_ms.max(1000)))
        .pool_idle_timeout(MODEL_POOL_IDLE_TIMEOUT)
        .pool_max_idle_per_host(MODEL_POOL_MAX_IDLE_PER_HOST)
        .tcp_keepalive(MODEL_TCP_KEEPALIVE);
    if skip_ssl_verify {
        builder = builder.danger_accept_invalid_certs(true);
    }
    if is_loopback_url(target_url) {
        builder = builder.no_proxy();
    } else if let Some(p) = proxy {
        let mut req_proxy = reqwest::Proxy::all(p.url).map_err(|_| ProviderError::Network {
            message: "invalid model HTTP proxy URL".into(),
            is_connection_failure: false,
            is_localhost_refused: false,
            is_ssl_cert: false,
        })?;
        if let Some(user) = p.username {
            req_proxy = req_proxy.basic_auth(user, p.password.unwrap_or(""));
        }
        builder = builder.proxy(req_proxy);
    }
    builder.build().map_err(|err| ProviderError::Network {
        message: format!("failed to build HTTP client: {err}"),
        is_connection_failure: false,
        is_localhost_refused: false,
        is_ssl_cert: false,
    })
}

fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut cur = err.source();
    while let Some(src) = cur {
        let s = src.to_string();
        if !parts.iter().any(|p| p.contains(&s)) {
            parts.push(s);
        }
        cur = src.source();
    }
    parts.join(": ")
}

pub fn classify_reqwest_error(err: &reqwest::Error, target_url: &str) -> ProviderError {
    let msg = format_error_chain(err);
    let lower = msg.to_ascii_lowercase();
    let is_ssl_cert = lower.contains("certificate")
        || lower.contains("unknown issuer")
        || lower.contains("invalid peer certificate");
    let is_refused = lower.contains("connection refused")
        || lower.contains("actively refused")
        || lower.contains("os error 111")
        || lower.contains("os error 61")
        || lower.contains("os error 10061");
    let is_localhost_refused = is_refused && is_loopback_url(target_url);
    let is_connection_failure = err.is_request()
        || err.is_timeout()
        || err.is_connect()
        || is_refused
        || lower.contains("dns error")
        || lower.contains("failed to lookup")
        || lower.contains("network is unreachable")
        || lower.contains("no route to host");
    let friendly = if err.is_timeout() || lower.contains("timed out") {
        format!("connection/request timed out ({msg})")
    } else if is_refused {
        format!("the connection was refused ({msg})")
    } else if lower.contains("dns") || lower.contains("lookup") {
        format!("DNS lookup failed; check network or api_base ({msg})")
    } else {
        format!("could not reach the service: {msg}")
    };
    ProviderError::Network {
        message: friendly,
        is_connection_failure,
        is_localhost_refused,
        is_ssl_cert,
    }
}

/// Apply user-configured `custom_headers` onto a reqwest `RequestBuilder`.
pub fn apply_custom_headers(
    mut req: reqwest::RequestBuilder,
    cfg: &FreehandConfig,
) -> reqwest::RequestBuilder {
    for (k, v) in &cfg.custom_headers {
        let key = k.trim();
        if !key.is_empty() {
            req = req.header(key, v.as_str());
        }
    }
    req
}

/// Format UUID string from hex `session_id` (for `session_id` / `x-session-id` affinity headers).
pub fn format_session_uuid(session_id: &str) -> String {
    uuid::Uuid::parse_str(session_id)
        .map(|u| u.hyphenated().to_string())
        .unwrap_or_else(|_| session_id.to_string())
}

/// Check non-streamed HTTP 200 JSON responses for gateway-embedded errors or truncated bodies.
pub fn check_json_reply<F>(data: Value, is_complete: F) -> Result<Value, ProviderError>
where
    F: FnOnce(&Value) -> bool,
{
    let Some(obj) = data.as_object() else {
        return Err(ProviderError::StreamInterrupted(
            "the API returned a non-object JSON payload".to_string(),
        ));
    };
    if let Some(err) = obj.get("error").filter(|v| !v.is_null()) {
        let err_obj = if err.is_object() {
            err.clone()
        } else {
            json!({"message": err.to_string()})
        };
        let code = err_obj
            .get("code")
            .or_else(|| err_obj.get("type"))
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let body = json!({"error": err_obj}).to_string();
        let retry_after_s = parse_retry_after_ms_from_body(&body);
        return Err(ProviderError::StreamFailure {
            code,
            body,
            retry_after_s,
        });
    }
    if !is_complete(&data) {
        return Err(ProviderError::StreamInterrupted(
            "the API returned an unfinished JSON response".into(),
        ));
    }
    Ok(data)
}

/// Unified provider dispatcher wrapping the three native wire-protocol implementations.
#[derive(Debug, Clone, Copy)]
pub struct Provider {
    pub kind: ProviderKind,
}

impl Provider {
    pub fn new(kind: ProviderKind) -> Self {
        Self { kind }
    }

    /// Build a native user message from Responses-style content parts (`input_text` / `input_image`).
    pub fn user_message(self, parts: &[Value]) -> Value {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::user_message(parts),
            ProviderKind::Anthropic => anthropic::user_message(parts),
            ProviderKind::OpenAiChat => openai_chat::user_message(parts),
            ProviderKind::GeminiNative => gemini::user_message(parts),
        }
    }

    /// Append a harness note or status line into `items` in the provider's native shape.
    pub fn append_note(self, items: &mut Vec<Value>, model: &str, text: &str) {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::append_note(items, text),
            ProviderKind::Anthropic => anthropic::append_note(items, model, text),
            ProviderKind::OpenAiChat => openai_chat::append_note(items, text),
            ProviderKind::GeminiNative => gemini::append_note(items, text),
        }
    }

    /// Build a native tool result item for `call_id`.
    pub fn tool_result(self, call_id: &str, output: &str) -> Value {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::tool_result(call_id, output),
            ProviderKind::Anthropic => anthropic::tool_result(call_id, output),
            ProviderKind::OpenAiChat => openai_chat::tool_result(call_id, output),
            ProviderKind::GeminiNative => gemini::tool_result(call_id, output),
        }
    }

    /// Extract `(items_to_append, tool_calls, assistant_reply_text)` from a normalized response.
    pub fn digest(
        self,
        resp: &NormalizedResponse,
        keep_reasoning: bool,
    ) -> (Vec<Value>, Vec<ExtractedToolCall>, String) {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::digest(resp, keep_reasoning),
            ProviderKind::Anthropic => anthropic::digest(resp, keep_reasoning),
            ProviderKind::OpenAiChat => openai_chat::digest(resp, keep_reasoning),
            ProviderKind::GeminiNative => gemini::digest(resp, keep_reasoning),
        }
    }

    /// Return call IDs that currently have no paired tool result in `items`.
    pub fn open_calls(self, items: &[Value]) -> Vec<String> {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::open_calls(items),
            ProviderKind::Anthropic => anthropic::open_calls(items),
            ProviderKind::OpenAiChat => openai_chat::open_calls(items),
            ProviderKind::GeminiNative => gemini::open_calls(items),
        }
    }

    /// Repair unpaired tool calls in place by inserting synthetic error results.
    pub fn pair_calls(self, items: &mut Vec<Value>, error_text: &str) -> usize {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::pair_calls(items, error_text),
            ProviderKind::Anthropic => anthropic::pair_calls(items, error_text),
            ProviderKind::OpenAiChat => openai_chat::pair_calls(items, error_text),
            ProviderKind::GeminiNative => gemini::pair_calls(items, error_text),
        }
    }

    /// Replace all attached images with a text placeholder after an image validation error.
    pub fn strip_images(self, items: &mut [Value]) -> usize {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::strip_images(items),
            ProviderKind::Anthropic => anthropic::strip_images(items),
            ProviderKind::OpenAiChat => openai_chat::strip_images(items),
            ProviderKind::GeminiNative => gemini::strip_images(items),
        }
    }

    /// Remove provider-specific reasoning items/blocks after a signature/verification rejection.
    pub fn strip_reasoning(self, items: &mut Vec<Value>) -> usize {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::strip_reasoning(items),
            ProviderKind::Anthropic => anthropic::strip_reasoning(items),
            ProviderKind::OpenAiChat => openai_chat::strip_reasoning(items),
            ProviderKind::GeminiNative => gemini::strip_reasoning(items),
        }
    }

    /// Send one HTTP/SSE request to the active provider.
    pub async fn send(self, ctx: &mut SendContext<'_>) -> Result<NormalizedResponse, ProviderError> {
        self.send_with_pool(ctx, &mut ModelHttpPool::default()).await
    }

    pub async fn send_with_pool(
        self,
        ctx: &mut SendContext<'_>,
        http: &mut ModelHttpPool,
    ) -> Result<NormalizedResponse, ProviderError> {
        match self.kind {
            ProviderKind::OpenAiResponses => openai_responses::send_with_pool(ctx, http).await,
            ProviderKind::Anthropic => anthropic::send_with_pool(ctx, http).await,
            ProviderKind::OpenAiChat => openai_chat::send_with_pool(ctx, http).await,
            ProviderKind::GeminiNative => gemini::send_with_pool(ctx, http).await,
        }
        .map_err(|err| transport::redact_error(err, ctx))
    }
}

#[cfg(test)]
mod model_http_pool_tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn terminal_body_cleanup_is_bounded_and_cancelable() {
        let cancel = CancellationToken::new();
        let mut stalled = futures_util::stream::pending::<Result<&[u8], ()>>();
        let started = tokio::time::Instant::now();
        drain_sse_tail(&mut stalled, &cancel, SSE_TAIL_CHUNKS, SSE_TAIL_BYTES).await;
        assert_eq!(started.elapsed(), SSE_TAIL_TIMEOUT);
        let mut endless = futures_util::stream::repeat(Ok::<_, ()>(&[][..]));
        let started = tokio::time::Instant::now();
        drain_sse_tail(&mut endless, &cancel, SSE_TAIL_CHUNKS, SSE_TAIL_BYTES).await;
        cancel.cancel();
        drain_sse_tail(&mut stalled, &cancel, SSE_TAIL_CHUNKS, SSE_TAIL_BYTES).await;
        assert!(started.elapsed().is_zero());
    }

    #[tokio::test(start_paused = true)]
    async fn delayed_footer_does_not_block_reply_and_drains_to_eof() {
        let mut pool = ModelHttpPool::default();
        let cancel = CancellationToken::new();
        let body = futures_util::stream::once(async {
            tokio::time::sleep(Duration::from_millis(75)).await;
            Ok::<_, ()>(&b"footer"[..])
        });
        let started = tokio::time::Instant::now();
        pool.finish_sse_body(Box::pin(body), &cancel);
        assert!(started.elapsed().is_zero());
        pool.sse_tail.take().unwrap().await.unwrap();
        assert_eq!(started.elapsed(), Duration::from_millis(75));
    }

    #[tokio::test]
    async fn replacing_or_dropping_pool_aborts_old_tail() {
        let mut pool = ModelHttpPool::default();
        let cancel = CancellationToken::new();
        let pending = || futures_util::stream::pending::<Result<&[u8], ()>>();
        pool.finish_sse_body(pending(), &cancel);
        let old = pool.sse_tail.as_ref().unwrap().abort_handle();
        pool.finish_sse_body(pending(), &cancel);
        let current = pool.sse_tail.as_ref().unwrap().abort_handle();
        drop(pool);
        tokio::task::yield_now().await;
        assert!(old.is_finished());
        assert!(current.is_finished());
    }

    #[tokio::test]
    async fn invalid_proxy_clears_pool_but_does_not_affect_loopback() {
        let mut pool = ModelHttpPool::default();
        let cfg = FreehandConfig {
            proxy_url: Some("http://[".into()),
            ..Default::default()
        };
        pool.client(&cfg, "http://127.0.0.1/v1/responses").unwrap();
        assert!(pool.active.as_ref().unwrap().0.loopback);
        assert!(pool.client(&cfg, "https://example.invalid/v1/responses").is_err());
        assert!(pool.active.is_none());
    }

    #[tokio::test]
    async fn pool_key_tracks_effective_transport_settings() {
        let mut pool = ModelHttpPool::default();
        let mut cfg = FreehandConfig {
            proxy_url: Some("http://localhost:9111".into()),
            proxy_username: Some("user".into()),
            proxy_password: Some("first".into()),
            ..Default::default()
        };
        let url = "https://example.invalid/v1/responses";
        pool.client(&cfg, url).unwrap();
        cfg.proxy_password = Some("second".into());
        cfg.skip_ssl_verify = true;
        cfg.stream_idle_timeout_ms = 17;
        pool.client(&cfg, url).unwrap();
        let settings = &pool.active.as_ref().unwrap().0;
        assert_eq!(settings.proxy.as_ref().unwrap().2.as_deref(), Some("second"));
        assert!(settings.skip_ssl_verify);
        assert_eq!(settings.idle_timeout_ms, 1000);
    }

    #[tokio::test(start_paused = true)]
    async fn stream_watchdog_catches_ping_only_stall_tool_input_wedge_and_max_duration() {
        let cfg = FreehandConfig {
            stream_first_byte_timeout_ms: 2_000,
            stream_idle_timeout_ms: 2_000,
            stream_tool_input_timeout_ms: 3_000,
            stream_max_duration_ms: Some(10_000),
            stream_heartbeat_ms: 0,
            ..Default::default()
        };
        let wd = StreamWatchdog::from_config(&cfg);
        assert!(wd.check_expired().is_none());

        // No first semantic event yet: the TTFT guard fires (keepalive pings are
        // not semantic progress) with an explicit gateway/quota diagnosis.
        tokio::time::advance(Duration::from_millis(2_100)).await;
        let err = wd.check_expired().expect("should expire the ttft budget");
        assert!(err.to_string().contains("first-byte timeout"));

        // After the first meaningful event the no-progress guard switches to mid-stream idle.
        let mut wd = StreamWatchdog::from_config(&cfg);
        wd.mark_progress();
        tokio::time::advance(Duration::from_millis(2_100)).await;
        let err = wd.check_expired().expect("should stall mid-stream");
        assert!(err.to_string().contains("stalled without meaningful progress"));

        // Meaningful progress resets stall timer; continuous tool-input chunks still hit tool guard.
        let mut wd = StreamWatchdog::from_config(&cfg);
        wd.mark_tool_input_progress();
        tokio::time::advance(Duration::from_millis(1_500)).await;
        wd.mark_tool_input_progress(); // resets idle, NOT tool_input_started_at
        assert!(wd.check_expired().is_none());
        tokio::time::advance(Duration::from_millis(1_600)).await;
        let err = wd.check_expired().expect("should trigger tool-input timeout");
        assert!(err.to_string().contains("tool-input assembly timed out"));

        // Starting a new tool call resets the per-tool assembly budget while keeping idle tracking.
        let mut wd = StreamWatchdog::from_config(&cfg);
        wd.begin_tool_input();
        tokio::time::advance(Duration::from_millis(1_800)).await;
        assert!(wd.check_expired().is_none());
        wd.begin_tool_input();
        tokio::time::advance(Duration::from_millis(1_800)).await;
        assert!(wd.check_expired().is_none());
        wd.mark_tool_input_progress();
        tokio::time::advance(Duration::from_millis(1_300)).await;
        let err = wd.check_expired().expect("second tool call should eventually expire");
        assert!(err.to_string().contains("tool-input assembly timed out"));

        // Completing tool input clears the tool guard; max_duration still caps endless streams.
        let mut wd = StreamWatchdog::from_config(&cfg);
        wd.mark_tool_input_progress();
        tokio::time::advance(Duration::from_millis(1_000)).await;
        wd.mark_tool_input_done();
        for _ in 0..9 {
            tokio::time::advance(Duration::from_millis(1_000)).await;
            wd.mark_progress();
        }
        let err = wd.check_expired().expect("should trigger max duration");
        assert!(err.to_string().contains("max duration"));
    }

    #[tokio::test(start_paused = true)]
    async fn stream_watchdog_heartbeats_are_phased_cadenced_and_never_mask_expiry() {
        let cfg = FreehandConfig {
            ..Default::default()
        }; // ttft 90s, idle 120s, heartbeat 25s
        let mut wd = StreamWatchdog::from_config(&cfg);
        tokio::time::advance(Duration::from_millis(24_999)).await;
        assert!(wd.due_heartbeat().is_none());
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(matches!(
            wd.due_heartbeat(),
            Some((StreamWaitPhase::FirstByte, 25_000))
        ));
        wd.mark_heartbeat_sent();
        assert!(wd.due_heartbeat().is_none());
        tokio::time::advance(Duration::from_millis(25_000)).await;
        assert!(matches!(
            wd.due_heartbeat(),
            Some((StreamWaitPhase::FirstByte, 50_000))
        ));

        // The first semantic event switches the phase and re-arms the heartbeat.
        wd.mark_heartbeat_sent();
        wd.mark_progress();
        assert!(wd.due_heartbeat().is_none());
        tokio::time::advance(Duration::from_millis(25_000)).await;
        assert!(matches!(
            wd.due_heartbeat(),
            Some((StreamWaitPhase::MidStreamIdle, 25_000))
        ));

        // An open tool-input assembly reports the tool phase on the same cadence.
        wd.mark_heartbeat_sent();
        wd.begin_tool_input();
        tokio::time::advance(Duration::from_millis(25_000)).await;
        assert!(matches!(
            wd.due_heartbeat(),
            Some((StreamWaitPhase::ToolInput, 25_000))
        ));

        // Heartbeats never mask a hard deadline: TTFT expiry wins with quota diagnosis.
        let ttft_cfg = FreehandConfig {
            stream_first_byte_timeout_ms: 2_000,
            ..Default::default()
        };
        let wd = StreamWatchdog::from_config(&ttft_cfg);
        tokio::time::advance(Duration::from_millis(2_100)).await;
        let msg = wd
            .check_expired()
            .expect("ttft expires")
            .to_string();
        assert!(msg.contains("first-byte timeout") && msg.contains("quota"), "{msg}");
    }

    #[tokio::test(start_paused = true)]
    async fn stream_watchdog_heartbeat_tick_is_the_earliest_deadline_until_progress() {
        let cfg = FreehandConfig {
            stream_heartbeat_ms: 5_000,
            ..Default::default()
        };
        let wd = StreamWatchdog::from_config(&cfg);
        assert_eq!(wd.next_deadline(), wd.started_at + Duration::from_millis(5_000));
        assert!(wd.next_deadline() < wd.started_at + wd.idle_timeout);

        // Progress pushes the tick out, but never past the phase budget.
        let mut wd = StreamWatchdog::from_config(&cfg);
        wd.mark_progress();
        assert_eq!(
            wd.next_deadline(),
            wd.last_progress_at + Duration::from_millis(5_000)
        );

        // Disabling heartbeats restores the pure hard-deadline behavior.
        let cfg = FreehandConfig {
            stream_heartbeat_ms: 0,
            ..Default::default()
        };
        let wd = StreamWatchdog::from_config(&cfg);
        assert_eq!(wd.next_deadline(), wd.started_at + wd.first_byte_timeout.unwrap());
    }

    #[test]
    fn detects_unsupported_reasoning_fields_and_vision_rejections() {
        assert_eq!(
            detect_unsupported_reasoning_field(r#"{"error":{"message":"Unknown field 'thinking'"}}"#),
            Some("thinking")
        );
        assert_eq!(
            detect_unsupported_reasoning_field(
                r#"{"error":{"message":"Unrecognized request argument supplied: reasoning_effort"}}"#
            ),
            Some("reasoning_effort")
        );
        assert_eq!(
            detect_unsupported_reasoning_field(r#"{"error":{"message":"Extra inputs are not permitted: `reasoning`"}}"#),
            Some("reasoning")
        );
        assert_eq!(
            detect_unsupported_reasoning_field(r#"{"error":{"message":"Rate limit exceeded for thinking model"}}"#),
            None
        );
        assert!(is_image_input_error("This model does not support image inputs"));
        assert!(is_image_input_error("vision is not enabled for this deployment"));
    }
}
