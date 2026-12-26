//! Negotiate optional top-level fields before reading a successful body. A rejection
//! must identify a field we actually sent. Each retry strictly shrinks the same JSON
//! object, so no retry budget, transcript edit or re-projection of inputs is needed.

use super::{
    apply_custom_headers, encode_and_trace, format_session_uuid, transport, ModelHttpPool,
    NormalizedResponse, Provider, ProviderError, SendContext,
};
use crate::config::{FreehandConfig, ProviderKind};
use crate::ports::{EventSinkPort, KernelEvent};
use rand::Rng;
use regex::Regex;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::cell::Cell;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

/// 共享路由冷却表的最大有限等待窗口（秒）。
/// 超过该阈值的 Retry-After 通常属于账号级/日级配额重置（如数十分钟到数天），
/// 不应写入全局共享冷却表锁死多号池路由，也不应在 `retry_budget_s: None` 时静默死等。
pub(crate) const MAX_ROUTE_COOLDOWN_S: f64 = 60.0;

/// 从响应体提取 `resets_in_seconds`（支持顶层或 `error` 对象内，兼容数组信封）。
fn parse_resets_in_seconds(body: &str) -> Option<f64> {
    let val: Value = serde_json::from_str(body.trim()).ok()?;
    let obj = match &val {
        Value::Array(arr) => arr.first()?.as_object()?,
        Value::Object(map) => map,
        _ => return None,
    };
    let raw = obj
        .get("error")
        .and_then(Value::as_object)
        .and_then(|e| e.get("resets_in_seconds"))
        .or_else(|| obj.get("resets_in_seconds"))?;
    let secs = raw.as_f64()?;
    (secs.is_finite() && secs >= 0.0).then_some(secs)
}

/// 判断一次 429 响应是否允许写入全局共享路由冷却表。
///
/// 不可重试的账号级配额耗尽（如 `usage_limit_reached`、`insufficient_quota` 等）
/// 以及携带超长 `resets_in_seconds` 或超长有限 `Retry-After` 的 429，
/// 均不写入共享冷却表，避免毒化多号池网关路由导致后续会话静默死等。
pub(super) fn should_publish_cooldown(
    body: &str,
    retry_after_s: Option<f64>,
    effective_wait_s: f64,
) -> bool {
    let code = super::extract_error_code(body);
    if super::is_non_retryable_code(code.as_deref()) {
        return false;
    }
    if parse_resets_in_seconds(body).is_some_and(|secs| secs > MAX_ROUTE_COOLDOWN_S) {
        return false;
    }
    // 有限可表示但超出上限的 Retry-After 不写入共享冷却表；
    // 不可表示/溢出的值（如 1e300）保留交由 publish 按 fail-closed 语义处理。
    let is_oversized_finite = |s: f64| {
        s.is_finite() && Duration::try_from_secs_f64(s).is_ok() && s > MAX_ROUTE_COOLDOWN_S
    };
    if is_oversized_finite(effective_wait_s) || retry_after_s.is_some_and(is_oversized_finite) {
        return false;
    }
    true
}

// The quota belongs to a provider route, not to a KernelSession or an HTTP
// connection pool. Retain only a digest, never an endpoint token, header value
// or account identifier in shared state (and never emit the key to telemetry).
#[derive(Clone, Copy, Hash, PartialEq, Eq)]
struct QuotaRoute([u8; 32]);

impl QuotaRoute {
    fn new(cfg: &FreehandConfig, key: Option<&str>) -> Self {
        let mut hash = Sha256::new();
        let mut field = |name: &str, value: &str| {
            for s in [name, value] {
                hash.update((s.len() as u64).to_be_bytes());
                hash.update(s.as_bytes());
            }
        };
        let endpoint = cfg.model_endpoint_url();
        let canonical = url::Url::parse(&endpoint).ok().map(|mut url| {
            url.set_fragment(None); // fragments are not sent to the gateway
            url.to_string()
        });
        field("endpoint", canonical.as_deref().unwrap_or(&endpoint));
        field("protocol", cfg.provider.as_str());
        let deployment = cfg.deployment_model();
        let extra = cfg.request_extra.as_ref();
        field(
            "deployment",
            extra
                .and_then(|m| m.get("model"))
                .and_then(Value::as_str)
                .unwrap_or(&deployment),
        );
        if let Some(binding) = &cfg.usage_labels.provider_instance_id {
            field("provider-instance", binding);
        }
        let account = ["account_instance_id", "accountInstanceId"]
            .iter()
            .find_map(|k| cfg.metadata.get(*k))
            .filter(|id| !id.trim().is_empty());
        if let Some(account) = account {
            field("account-instance", account);
        } else if let Some(key) = key {
            field("credential", key);
        }
        for name in ["route", "provider", "deployment"] {
            if let Some(value) = extra.and_then(|m| m.get(name)) {
                field(name, &value.to_string());
            }
        }
        let mut headers: Vec<_> = cfg
            .custom_headers
            .iter()
            .filter_map(|(name, value)| {
                let name = name.trim().to_ascii_lowercase();
                // Per-worker trace IDs, sticky conversation handles and arbitrary
                // presentation headers do not create a new quota. Bind only
                // credentials and routing/account selectors.
                let credential = [
                    "authorization",
                    "api-key",
                    "apikey",
                    "api_key",
                    "token",
                    "cookie",
                    "secret",
                    "subscription-key",
                ]
                .iter()
                .any(|s| name.contains(s));
                let selector = [
                    "route",
                    "routing",
                    "deployment",
                    "account",
                    "tenant",
                    "organization",
                    "project",
                    "region",
                    "subscription",
                    "group",
                ]
                .iter()
                .any(|s| name.contains(s));
                if !(selector || credential) || (account.is_some() && credential) {
                    return None;
                }
                Some((name, value))
            })
            .collect();
        headers.sort_unstable();
        for (name, value) in headers {
            field(&name, value);
        }
        Self(hash.finalize().into())
    }

    fn publish(self, minimum_s: f64) {
        let now = Instant::now();
        // An explicit zero still needs a recovery spread; an unrepresentable
        // Retry-After fails closed rather than wrapping or clamping it down.
        let until = Duration::try_from_secs_f64(minimum_s)
            .ok()
            .and_then(|d| now.checked_add(d.max(Duration::from_millis(1))));
        // 有限可表示但超过上限的长周期冷却（如账号级 219062s）直接跳过，
        // 避免锁死全局共享路由导致 retry_budget_s: None 的会话静默死等。
        if until.is_some() && minimum_s > MAX_ROUTE_COOLDOWN_S {
            tracing::warn!(
                retry_after_s = minimum_s,
                max_cooldown_s = MAX_ROUTE_COOLDOWN_S,
                "skipping oversized finite route cooldown window to avoid locking shared route"
            );
            return;
        }
        let mut windows = windows().lock().expect("quota windows");
        windows.retain(|_, w| w.is_none_or(|end| end > now));
        windows
            .entry(self)
            .and_modify(|old| {
                *old = match (*old, until) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    _ => None,
                };
            })
            .or_insert(until);
    }

    #[cfg(test)]
    async fn admit(
        self,
        budget: Option<f64>,
        cancel: &CancellationToken,
    ) -> (Result<(), ProviderError>, Duration) {
        self.admit_with_observer(budget, cancel, |_| {}).await
    }

    async fn admit_with_observer(
        self,
        budget: Option<f64>,
        cancel: &CancellationToken,
        mut on_wait: impl FnMut(f64),
    ) -> (Result<(), ProviderError>, Duration) {
        let start = Instant::now();
        let mut slept = false;
        let result = loop {
            if cancel.is_cancelled() {
                break Err(ProviderError::Cancelled);
            }
            let now = Instant::now();
            // Copy the window and release the lock before sleeping or sending.
            let window = {
                let mut table = windows().lock().expect("quota windows");
                match table.get(&self).copied() {
                    Some(Some(floor)) if floor <= now => {
                        table.remove(&self);
                        None
                    }
                    live => live,
                }
            };
            let Some(floor) = window else {
                break Ok(());
            };
            // 双保险：即使表里出现超出 MAX_ROUTE_COOLDOWN_S 的窗口也直接 fail-fast，绝不死等。
            let release = floor.and_then(|f| {
                let floor_remaining_s = f.saturating_duration_since(now).as_secs_f64();
                (floor_remaining_s <= MAX_ROUTE_COOLDOWN_S)
                    .then(|| release_at(f, &mut rand::thread_rng()))
                    .flatten()
            });
            // Draw per admission (not once per shared window). Every worker
            // waits on the *far* side of the maximum Retry-After seen so far.
            let Some(at) = release.filter(|at| {
                budget.is_none_or(|b| at.saturating_duration_since(start).as_secs_f64() <= b)
            }) else {
                break Err(ProviderError::HttpStatus {
                    status: 429,
                    body: "Shared route cooldown exceeds the available retry budget, cap, or timer range"
                        .into(),
                    retry_after_s: floor.map(|t| t.saturating_duration_since(now).as_secs_f64()),
                });
            };
            let wait_s = at.saturating_duration_since(now).as_secs_f64();
            tracing::info!(
                wait_s,
                remaining_budget_s = ?budget,
                "waiting on shared route 429 cooldown before sending request"
            );
            on_wait(wait_s);
            slept = true;
            tokio::select! {
                biased;
                _ = cancel.cancelled() => break Err(ProviderError::Cancelled),
                _ = tokio::time::sleep_until(at) => {}
            }
            // Another 429 may have extended the same floor while we slept.
        };
        (
            result,
            if slept {
                start.elapsed()
            } else {
                Duration::ZERO
            },
        )
    }
}

fn release_at(floor: Instant, rng: &mut impl Rng) -> Option<Instant> {
    floor.checked_add(Duration::from_micros(rng.gen_range(5_000..=125_000)))
}

type Windows = HashMap<QuotaRoute, Option<Instant>>; // Some(key -> None) = out of timer range
fn windows() -> &'static Mutex<Windows> {
    static WINDOWS: OnceLock<Mutex<Windows>> = OnceLock::new();
    WINDOWS.get_or_init(Mutex::default)
}

// Optional-field/continuation negotiation may send more than one POST within
// one Provider::send_with_pool. Charge gate waits to *one* retry budget without
// changing SendContext's public literal or the individual provider adapters.
struct Admission {
    route: QuotaRoute,
    remaining: Option<f64>,
    waited: Cell<Duration>,
    blocked: Cell<bool>,
    retry_announced: Cell<bool>,
    events: Option<Arc<dyn EventSinkPort>>,
}
tokio::task_local! { static ADMISSION: Admission; }

pub(crate) struct GovernedResponse {
    pub result: Result<NormalizedResponse, ProviderError>,
    pub waited: Duration,
    pub blocked_locally: bool,
}

impl Provider {
    pub(crate) async fn send_with_cooldown(
        self,
        ctx: &mut SendContext<'_>,
        http: &mut ModelHttpPool,
        remaining: Option<f64>,
        fallback_s: f64,
        retry_announced: bool,
        events: Option<Arc<dyn EventSinkPort>>,
    ) -> GovernedResponse {
        let route = QuotaRoute::new(ctx.cfg, ctx.api_key);
        let state = Admission {
            route,
            remaining,
            waited: Cell::default(),
            blocked: Cell::default(),
            retry_announced: Cell::new(retry_announced),
            events,
        };
        ADMISSION
            .scope(state, async {
                let result = match self.kind {
                    // The OpenAI post loop admits each actual send below.
                    ProviderKind::OpenAiResponses | ProviderKind::OpenAiChat => {
                        self.send_with_pool(ctx, http).await
                    }
                    _ => match admit_post(route, ctx.cfg.retry_budget_s, &ctx.cancel).await {
                        Ok(()) => self.send_with_pool(ctx, http).await,
                        Err(e) => Err(e),
                    },
                };
                ADMISSION.with(|a| {
                    let blocked_locally = a.blocked.get();
                    if !blocked_locally {
                        if let Err(ProviderError::HttpStatus {
                            status: 429,
                            body,
                            retry_after_s,
                        }) = &result
                        {
                            let wait_s = retry_after_s.unwrap_or(fallback_s);
                            // 仅对可重试的短时 429 发布共享冷却窗口，避免账号级配额耗尽毒化全局路由。
                            if should_publish_cooldown(body, *retry_after_s, wait_s) {
                                route.publish(wait_s);
                            } else {
                                tracing::warn!(
                                    retry_after_s = ?retry_after_s,
                                    error_code = ?super::extract_error_code(body),
                                    "skipping shared route cooldown publish for non-retryable or oversized 429"
                                );
                            }
                        }
                    }
                    GovernedResponse {
                        result,
                        waited: a.waited.get(),
                        blocked_locally,
                    }
                })
            })
            .await
    }
}

async fn admit_post(
    route: QuotaRoute,
    budget: Option<f64>,
    cancel: &CancellationToken,
) -> Result<(), ProviderError> {
    let budget = ADMISSION
        .try_with(|a| {
            a.remaining
                .map(|b| (b - a.waited.get().as_secs_f64()).max(0.0))
        })
        .unwrap_or(budget);
    let (result, elapsed) = route
        .admit_with_observer(budget, cancel, |wait_s| {
            let _ = ADMISSION.try_with(|a| {
                // 若上一轮刚对同一次 HTTP 429 上抛过 Retry，消费该标记避免重复提示；
                // 新会话/兄弟会话首次命中冷却或窗口被延长时，必须通知 UI，避免静默假死。
                if a.retry_announced.replace(false) {
                    return;
                }
                if let Some(events) = &a.events {
                    events.emit(KernelEvent::Retry {
                        reason: format!(
                            "Waiting for shared route rate-limit cooldown ({wait_s:.2}s)"
                        ),
                        status: Some(429),
                        wait_s,
                        attempt: 0,
                        max_retries: None,
                        layer: "cooldown".into(),
                    });
                }
            });
        })
        .await;
    let _ = ADMISSION.try_with(|a| {
        a.waited.set(a.waited.get().saturating_add(elapsed));
        a.blocked.set(result.is_err());
    });
    result
}

const OPTIONAL: &[&str] = &[
    "service_tier",
    "stream_options",
    "reasoning_effort",
    "enable_thinking",
    "reasoning_split",
    "thinking",
    "reasoning",
];

fn field(name: &str) -> Option<&'static str> {
    OPTIONAL
        .iter()
        .copied()
        .find(|s| s.eq_ignore_ascii_case(name))
}

fn rejected_in_message(message: &str) -> Option<&'static str> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        let fields = OPTIONAL.join("|");
        Regex::new(&format!(
            r#"(?ix)
            \b(?:unknown|unrecognized|unexpected|unsupported|invalid|not \s+ supported|does \s+ not \s+ support|extra \s+ inputs \s+ are \s+ not \s+ permitted)
            (?:\s+(?:the|request|keyword|additional|argument|parameter|param|field|key|value|for|of|supplied|named))*\s*[:=]?\s*['"\x60]?(?P<after>{fields})\b
            |
            \b(?P<before>{fields})\b['"\x60]?\s*(?:(?:parameter|field|value|is|was|are)\s+)*:?\s*
            (?:unknown|unrecognized|unexpected|unsupported|invalid|not\s+(?:a\s+valid|allowed|supported|permitted)|must\s+be|should\s+be)
            "#,
        )).expect("valid optional-field matcher")
    });
    let caps = re.captures(message)?;
    field(caps.name("before").or_else(|| caps.name("after"))?.as_str())
}

fn validation_error(err: &Value) -> Option<&'static str> {
    if let Some(text) = err.as_str() {
        return rejected_in_message(text);
    }
    let msg = err
        .get("message")
        .or_else(|| err.get("msg"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // OpenAI error.param and FastAPI/Pydantic detail[].loc distinguish the
    // rejected field from arbitrary values in the echoed request (input).
    let param = if let Some(loc) = err.get("loc").and_then(Value::as_array) {
        match loc.as_slice() {
            [p] => p.as_str(),
            [root, p] if root.as_str() == Some("body") => p.as_str(),
            _ => return None,
        }
    } else {
        err.get("param").and_then(Value::as_str)
    };
    if let Some(param) = param {
        let field = field(param.split('.').next()?)?;
        let code = err
            .get("code")
            .and_then(Value::as_str)
            .or_else(|| err.get("type").and_then(Value::as_str))
            .unwrap_or("");
        let lower = msg.to_ascii_lowercase();
        return (matches!(
            code,
            "unsupported_parameter"
                | "unknown_parameter"
                | "invalid_parameter"
                | "unsupported_value"
                | "invalid_value"
                | "extra_forbidden"
                | "value_error.extra"
                | "literal_error"
                | "enum"
        ) || [
            "unknown",
            "unsupported",
            "not supported",
            "not allowed",
            "invalid value",
            "not permitted",
            "unrecognized",
            "unexpected",
            "must be",
            "should be",
        ]
        .iter()
        .any(|s| lower.contains(s)))
        .then_some(field);
    }
    rejected_in_message(msg)
}

pub(super) fn rejected_field(body: &str) -> Option<&'static str> {
    if let Ok(v) = serde_json::from_str::<Value>(body) {
        let v = v.as_array().and_then(|arr| arr.first()).unwrap_or(&v);
        let err = v.get("error").unwrap_or(v);
        if let Some(detail) = err.get("detail") {
            if let Some(errors) = detail.as_array() {
                return errors.iter().find_map(validation_error);
            }
            if detail.is_string() {
                return validation_error(detail);
            }
        }
        validation_error(err)
    } else {
        rejected_in_message(body)
    }
}

pub(super) fn strip_remembered(body: &mut Map<String, Value>, ctx: &SendContext<'_>) {
    if *ctx.no_stream_options {
        body.remove("stream_options");
    }
    for field in ctx.unsupported_reasoning_fields.iter() {
        body.remove(field);
    }
}

pub(super) async fn post(
    ctx: &mut SendContext<'_>,
    http: &mut ModelHttpPool,
    url: &str,
    mut body: Value,
    items_key: &'static str,
    affinity_header: Option<&'static str>,
) -> Result<reqwest::Response, ProviderError> {
    super::apply_catalog_request(ctx, &mut body)?;
    if let Some(object) = body.as_object_mut() {
        strip_remembered(object, ctx);
    }
    let scoped = ADMISSION.try_with(|a| a.route).ok();
    let route = scoped.unwrap_or_else(|| QuotaRoute::new(ctx.cfg, ctx.api_key));
    let client = http.client(ctx.cfg, url)?;
    loop {
        admit_post(route, ctx.cfg.retry_budget_s, &ctx.cancel).await?;
        if ctx.cancel.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        let bytes = encode_and_trace(ctx, &mut body, items_key, &[])?;
        let mut req = client
            .post(url)
            .header("Content-Type", "application/json")
            .header("Accept", "text/event-stream, application/json");
        if let Some(key) = ctx.api_key {
            req = req.bearer_auth(key);
        }
        if let Some(header) = affinity_header {
            req = req.header(header, format_session_uuid(ctx.session_id));
        }
        let req = apply_custom_headers(req, ctx.cfg).body(bytes);
        let result = transport::send_http(req, url, ctx).await;
        // Standalone provider users have no outer kernel retry loop.
        if scoped.is_none() {
            if let Err(ProviderError::HttpStatus {
                status: 429,
                body,
                retry_after_s,
            }) = &result
            {
                let wait_s = retry_after_s.unwrap_or(0.25);
                if should_publish_cooldown(body, *retry_after_s, wait_s) {
                    route.publish(wait_s);
                } else {
                    tracing::warn!(
                        retry_after_s = ?retry_after_s,
                        error_code = ?super::extract_error_code(body),
                        "skipping shared route cooldown publish for non-retryable or oversized 429"
                    );
                }
            }
        }
        if let Err(ProviderError::HttpStatus {
            status: 400 | 422,
            body: diagnostic,
            ..
        }) = &result
        {
            if let Some(field) = rejected_field(diagnostic) {
                if body.as_object_mut().and_then(|m| m.remove(field)).is_some() {
                    if field == "stream_options" {
                        *ctx.no_stream_options = true;
                    } else {
                        ctx.unsupported_reasoning_fields.insert(field.to_owned());
                    }
                    continue;
                }
            }
        }
        return result;
    }
}

#[cfg(test)]
#[path = "route_cooldown_tests.rs"]
mod cooldown_tests;
