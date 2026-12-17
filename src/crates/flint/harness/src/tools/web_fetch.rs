//! Deferred `WebFetch` tool for reading public HTTP/HTTPS documents without bloating eager schema tokens.
//!
//! Because HTTP `GET` is strictly read-only and idempotent, transient network errors and retryable
//! upstream HTTP statuses (`429`, `500`, `502`, `503`, `504`) are retried up to
//! `MAX_TRANSIENT_RETRIES` times with bounded exponential backoff while respecting `ctx.cancel`.
//! Non-retryable `4xx` client/business errors (e.g. `400`, `401`, `403`, `404`) fail fast without
//! wasting retries or extra LLM turns.

use std::sync::OnceLock;
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use serde_json::{json, Value};

use flint_kernel::providers::build_http_client;
use flint_kernel::transcript::truncate_middle;
use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

const MAX_FETCH_CHARS: usize = 32_000;
const MAX_TRANSIENT_RETRIES: u32 = 2;
const BASE_RETRY_BACKOFF_MS: u64 = 350;
const MAX_RETRY_AFTER_MS: u64 = 2_500;

#[derive(Default)]
pub struct WebFetchTool;

/// Return `true` only for transient upstream/rate-limit HTTP statuses safe to retry on GET.
fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504)
}

/// Return `true` for transient transport/connection errors (never TLS certificate or invalid URL errors).
fn is_retryable_reqwest_error(err: &reqwest::Error) -> bool {
    if err.is_builder() || err.is_redirect() {
        return false;
    }
    let msg = err.to_string().to_ascii_lowercase();
    if msg.contains("certificate") || msg.contains("invalid peer") || msg.contains("unknown issuer") {
        return false;
    }
    err.is_timeout()
        || err.is_connect()
        || err.is_body()
        || err.is_request()
        || msg.contains("connection reset")
        || msg.contains("broken pipe")
        || msg.contains("unexpected eof")
        || msg.contains("temporarily unavailable")
}

/// Bounded exponential backoff delay for retry attempt `attempt` (0-based), honoring a short
/// numeric `Retry-After` header when present and capping to `MAX_RETRY_AFTER_MS`.
fn retry_backoff_duration(attempt: u32, retry_after_secs: Option<u64>) -> Duration {
    let exp_ms = BASE_RETRY_BACKOFF_MS.saturating_mul(1u64 << attempt.min(4));
    let header_ms = retry_after_secs.map(|s| s.saturating_mul(1_000));
    Duration::from_millis(
        header_ms
            .unwrap_or(exp_ms)
            .max(exp_ms)
            .min(MAX_RETRY_AFTER_MS),
    )
}

async fn sleep_cancelable(
    delay: Duration,
    cancel: &tokio_util::sync::CancellationToken,
) -> Result<(), ToolError> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(ToolError::Cancelled),
        _ = tokio::time::sleep(delay) => Ok(()),
    }
}
fn strip_html(html: &str) -> String {
    static SCRIPT_RE: OnceLock<Regex> = OnceLock::new();
    static STYLE_RE: OnceLock<Regex> = OnceLock::new();
    static TAG_RE: OnceLock<Regex> = OnceLock::new();
    static WS_RE: OnceLock<Regex> = OnceLock::new();

    let script_re = SCRIPT_RE
        .get_or_init(|| Regex::new(r"(?is)<script[^>]*>.*?</script>").expect("valid regex"));
    let style_re = STYLE_RE
        .get_or_init(|| Regex::new(r"(?is)<style[^>]*>.*?</style>").expect("valid regex"));
    let tag_re = TAG_RE.get_or_init(|| Regex::new(r"<[^>]+>").expect("valid regex"));
    let ws_re = WS_RE.get_or_init(|| Regex::new(r"\n{3,}").expect("valid regex"));

    let s = script_re.replace_all(html, " ");
    let s = style_re.replace_all(&s, " ");
    let s = tag_re.replace_all(&s, "\n");
    let cleaned = s
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    ws_re.replace_all(&cleaned, "\n\n").into_owned()
}

#[async_trait]
impl KernelTool for WebFetchTool {
    fn name(&self) -> &str {
        "WebFetch"
    }

    fn description(&self) -> String {
        "Fetch a public HTTP/HTTPS URL and return readable text (HTML tags stripped, truncated safely).".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "url": { "type": "string", "description": "HTTP or HTTPS URL to fetch." },
                "max_chars": { "type": "integer", "minimum": 500, "maximum": 100000 }
            },
            "required": ["url"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Deferred
    }

    fn concurrency_safe(&self, _input: &Value) -> bool {
        true
    }

    fn permission_intents(&self, input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        let target = input
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        vec![PermissionIntent::Network { target }]
    }

    fn display_description(&self, input: &Value) -> String {
        let url = input.get("url").and_then(Value::as_str).unwrap_or("URL");
        format!("Fetch {url}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let url = input
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| s.starts_with("http://") || s.starts_with("https://"))
            .ok_or_else(|| ToolError::InvalidInput("WebFetch requires an http:// or https:// `url`".into()))?;
        let max_chars = input
            .get("max_chars")
            .and_then(Value::as_u64)
            .map(|v| (v as usize).clamp(500, 100_000))
            .unwrap_or(MAX_FETCH_CHARS);

        let client = build_http_client(
            ctx.config.skip_ssl_verify,
            30_000,
            url,
            ctx.config.http_proxy(),
        )
        .map_err(|e| ToolError::Execution(e.to_string()))?;

        let mut attempt = 0u32;
        let (status, content_type, raw, retries_used) = loop {
            if ctx.cancel.is_cancelled() {
                return Err(ToolError::Cancelled);
            }
            let send_res = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                res = client.get(url).send() => res,
            };
            let resp = match send_res {
                Ok(r) => r,
                Err(err) => {
                    if attempt < MAX_TRANSIENT_RETRIES && is_retryable_reqwest_error(&err) {
                        let delay = retry_backoff_duration(attempt, None);
                        attempt += 1;
                        sleep_cancelable(delay, &ctx.cancel).await?;
                        continue;
                    }
                    return Err(ToolError::Execution(err.to_string()));
                }
            };
            let status = resp.status();
            let retry_after_secs = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.trim().parse::<u64>().ok());
            let content_type = resp
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();

            if is_retryable_http_status(status) && attempt < MAX_TRANSIENT_RETRIES {
                let delay = retry_backoff_duration(attempt, retry_after_secs);
                attempt += 1;
                sleep_cancelable(delay, &ctx.cancel).await?;
                continue;
            }

            let body_res = tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => return Err(ToolError::Cancelled),
                res = resp.text() => res,
            };
            match body_res {
                Ok(raw) => break (status, content_type, raw, attempt),
                Err(err) => {
                    if attempt < MAX_TRANSIENT_RETRIES && is_retryable_reqwest_error(&err) {
                        let delay = retry_backoff_duration(attempt, None);
                        attempt += 1;
                        sleep_cancelable(delay, &ctx.cancel).await?;
                        continue;
                    }
                    return Err(ToolError::Execution(err.to_string()));
                }
            }
        };

        if !status.is_success() {
            return Ok(ToolOutput::error(format!(
                "WebFetch {url}: HTTP {status}\n{}",
                truncate_middle(&raw, 2000, None)
            )));
        }

        let readable = if content_type.contains("html") || raw.trim_start().starts_with('<') {
            strip_html(&raw)
        } else {
            raw
        };
        let body = truncate_middle(&readable, max_chars, None);

        Ok(ToolOutput {
            content_for_llm: body,
            structured_result: Some(json!({
                "url": url,
                "status": status.as_u16(),
                "content_type": content_type,
                "retries": retries_used,
            })),
            ..Default::default()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::routing::get;
    use axum::Router;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    fn make_ctx(dir: &std::path::Path, cancel: CancellationToken) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.to_path_buf();
        ToolCtx {
            session_id: "sess-wf".into(),
            session_dir: dir.to_path_buf(),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir),
            cancel,
        }
    }

    #[test]
    fn retryable_status_classification_and_backoff_bounds() {
        for code in [
            StatusCode::REQUEST_TIMEOUT,
            StatusCode::TOO_MANY_REQUESTS,
            StatusCode::INTERNAL_SERVER_ERROR,
            StatusCode::BAD_GATEWAY,
            StatusCode::SERVICE_UNAVAILABLE,
            StatusCode::GATEWAY_TIMEOUT,
        ] {
            assert!(is_retryable_http_status(code), "{code} should retry");
        }
        for code in [
            StatusCode::OK,
            StatusCode::BAD_REQUEST,
            StatusCode::UNAUTHORIZED,
            StatusCode::FORBIDDEN,
            StatusCode::NOT_FOUND,
            StatusCode::UNPROCESSABLE_ENTITY,
        ] {
            assert!(!is_retryable_http_status(code), "{code} must not retry");
        }
        assert_eq!(retry_backoff_duration(0, None), Duration::from_millis(350));
        assert_eq!(retry_backoff_duration(1, None), Duration::from_millis(700));
        assert_eq!(
            retry_backoff_duration(0, Some(60)),
            Duration::from_millis(MAX_RETRY_AFTER_MS)
        );
    }

    #[tokio::test]
    async fn retries_transient_503_and_429_then_succeeds() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/flaky",
            get(move || {
                let hits = Arc::clone(&hits_c);
                async move {
                    match hits.fetch_add(1, Ordering::SeqCst) {
                        0 => (StatusCode::SERVICE_UNAVAILABLE, "upstream busy"),
                        1 => (StatusCode::TOO_MANY_REQUESTS, "slow down"),
                        _ => (StatusCode::OK, "<html><body><h1>Recovered!</h1></body></html>"),
                    }
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), CancellationToken::new());
        let out = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/flaky") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!out.is_error);
        assert_eq!(out.content_for_llm.trim(), "Recovered!");
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert_eq!(out.structured_result.unwrap()["retries"], 2);
    }

    #[tokio::test]
    async fn never_retries_non_transient_404_client_error() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_c = Arc::clone(&hits);
        let app = Router::new().route(
            "/missing",
            get(move || {
                let hits = Arc::clone(&hits_c);
                async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    (StatusCode::NOT_FOUND, "not found")
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), CancellationToken::new());
        let out = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/missing") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(out.is_error);
        assert!(out.content_for_llm.contains("HTTP 404"));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "404 must never be retried");
    }

    #[tokio::test]
    async fn cancels_immediately_during_retry_backoff() {
        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        let app = Router::new().route(
            "/always503",
            get(move || {
                let cancel_trigger = cancel_trigger.clone();
                async move {
                    cancel_trigger.cancel();
                    (StatusCode::SERVICE_UNAVAILABLE, "overloaded")
                }
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path(), cancel);
        let err = WebFetchTool
            .execute(
                json!({ "url": format!("http://{addr}/always503") }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap_err();
        assert!(matches!(err, ToolError::Cancelled), "got {err:?}");
    }
}
