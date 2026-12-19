//! Transport boundaries shared by the native wire adapters. Negotiation and retries
//! operate on status/errors, never on partial model output.

use super::{
    check_json_reply, classify_reqwest_error, parse_retry_after, parse_retry_after_ms_from_body,
    ProviderError, SendContext, StreamEvent, StreamWaitPhase, StreamWatchdog,
};
use eventsource_stream::{Event, EventStreamError};
use futures_util::TryStreamExt;
use futures_util::{Stream, StreamExt};
use regex::Regex;
use reqwest::header::HeaderMap;
use reqwest::{RequestBuilder, Response};
use serde_json::Value;
use std::{sync::OnceLock, time::Duration};
use tokio_util::sync::CancellationToken;

use super::StreamCallback;

const MAX_ERROR_BYTES: usize = 64 * 1024;

/// Bound time to headers (including a proxy that accepts the socket but never forwards
/// the request). This is the TTFT phase: a silent gateway fails at the first-byte
/// budget, not the full idle budget. Emit gentle waiting heartbeats so hosts can
/// show "still waiting" instead of a frozen UI. Do not put a request-wide deadline
/// on a healthy, long-lived SSE stream.
pub(super) async fn send_http(
    req: RequestBuilder,
    url: &str,
    ctx: &mut SendContext<'_>,
) -> Result<Response, ProviderError> {
    let timeout = StreamWatchdog::header_wait_timeout(ctx.cfg);
    let heartbeat = (ctx.cfg.stream_heartbeat_ms > 0)
        .then(|| Duration::from_millis(ctx.cfg.stream_heartbeat_ms.max(10)));
    let started = tokio::time::Instant::now();
    let deadline = started + timeout;
    let mut send = Box::pin(req.send());
    let mut next_heartbeat = heartbeat.map(|interval| started + interval);
    let mut resp = loop {
        let tick = next_heartbeat.unwrap_or(deadline).min(deadline);
        tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
            res = &mut send => {
                break res.map_err(|err| classify_reqwest_error(&err.without_url(), url))?;
            }
            _ = tokio::time::sleep_until(tick) => {
                if tokio::time::Instant::now() >= deadline {
                    return Err(ProviderError::Network {
                        message: format!(
                            "timed out waiting for model response headers after {:.1}s (first-byte timeout; the upstream gateway may be unresponsive, rate-limited, or out of quota)",
                            timeout.as_secs_f64()
                        ),
                        is_connection_failure: true,
                        is_localhost_refused: false,
                        is_ssl_cert: false,
                    });
                }
                let Some(interval) = heartbeat else {
                    continue;
                };
                (ctx.on_stream)(StreamEvent::Waiting {
                    phase: StreamWaitPhase::FirstByte,
                    waited_ms: tokio::time::Instant::now()
                        .saturating_duration_since(started)
                        .as_millis() as u64,
                });
                next_heartbeat = Some(tokio::time::Instant::now() + interval);
            }
        }
    };
    if resp.status().is_success() {
        return Ok(resp);
    }
    let status = resp.status().as_u16();
    let hint = parse_retry_after(resp.headers());
    // Reading an error body is a post-headers operation: keep it on the idle
    // budget (the pre-split behavior), not on the TTFT budget.
    let body_timeout = Duration::from_millis(ctx.cfg.stream_idle_timeout_ms.max(1000));
    let read = async {
        let mut bytes = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|_| "could not read HTTP error body")?
        {
            if chunk.len() > MAX_ERROR_BYTES - bytes.len() {
                // Do not expose a prefix that may end halfway through a credential.
                return Err("oversized HTTP error body omitted");
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    let body = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => return Err(ProviderError::Cancelled),
        result = tokio::time::timeout(body_timeout, read) =>
            result.unwrap_or(Err("timed out reading HTTP error body")).unwrap_or_else(str::to_owned),
    };
    Err(ProviderError::HttpStatus {
        status,
        retry_after_s: hint.or_else(|| parse_retry_after_ms_from_body(&body)),
        body,
    })
}

pub(super) fn is_sse(headers: &HeaderMap, requested: bool) -> bool {
    let ct = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    ct.contains("event-stream") || (requested && !ct.contains("json"))
}

pub(super) async fn read_json(
    resp: Response,
    ctx: &mut SendContext<'_>,
) -> Result<Value, ProviderError> {
    let timeout = Duration::from_millis(ctx.cfg.stream_idle_timeout_ms.max(1000));
    tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => Err(ProviderError::Cancelled),
        result = tokio::time::timeout(timeout, resp.json()) => result
            .map_err(|_| ProviderError::StreamInterrupted("timed out reading complete JSON reply".into()))?
            .map_err(|e| ProviderError::StreamInterrupted(format!("could not read complete JSON reply: {}", e.without_url()))),
    }
}

/// HTTP Retry-After has precedence over nonstandard body hints, including
/// when a gateway reports a failure inside a 200 JSON/SSE response.
pub(super) fn retry_hint(headers: &HeaderMap, body: &str) -> Option<f64> {
    parse_retry_after(headers).or_else(|| parse_retry_after_ms_from_body(body))
}

pub(super) fn check_reply(
    data: Value,
    headers: &HeaderMap,
    complete: impl FnOnce(&Value) -> bool,
) -> Result<Value, ProviderError> {
    check_json_reply(data, complete).map_err(|mut err| {
        if let ProviderError::StreamFailure { retry_after_s, .. } = &mut err {
            *retry_after_s = parse_retry_after(headers).or(*retry_after_s);
        }
        err
    })
}

/// SSE permits one leading UTF-8 BOM. eventsource-stream 0.2.x treats its
/// three-byte scalar as a one-byte slice. Normalize only the preamble, even
/// when it spans HTTP frames; all ordinary model data stays zero-copy here.
pub(super) fn sse_bytes(
    resp: Response,
) -> impl Stream<Item = Result<impl AsRef<[u8]> + Send, reqwest::Error>> + Send {
    const BOM: &[u8] = b"\xef\xbb\xbf";
    let mut prefix = Some(0);
    resp.bytes_stream().map_ok(move |chunk| {
        let Some(seen) = prefix else {
            return chunk;
        };
        let n = (BOM.len() - seen).min(chunk.len());
        if chunk[..n] == BOM[seen..seen + n] {
            if seen + n < BOM.len() {
                prefix = Some(seen + n);
                return chunk.slice(..0);
            }
            prefix = None;
            // A blank line is inert and keeps a second BOM from being mistaken
            // for the start of the stream by the downstream UTF-8 parser.
            return [b"\n".as_slice(), &chunk[n..]].concat().into();
        }
        prefix = None;
        if seen == 0 {
            chunk
        } else {
            [&BOM[..seen], chunk.as_ref()].concat().into()
        }
    })
}

pub(super) async fn next_sse<S>(
    stream: &mut S,
    watchdog: &mut StreamWatchdog,
    cancel: &CancellationToken,
    footer_deadline: Option<tokio::time::Instant>,
    on_stream: &mut StreamCallback<'_>,
) -> Result<Option<Event>, ProviderError>
where
    S: Stream<Item = Result<Event, EventStreamError<reqwest::Error>>> + Unpin,
{
    if cancel.is_cancelled() {
        return Err(ProviderError::Cancelled);
    }
    // Ready frames must not starve a deadline, even on a ping-only connection.
    if let Some(deadline) = footer_deadline {
        if tokio::time::Instant::now() >= deadline {
            return Ok(None);
        }
    } else if let Some(err) = watchdog.check_expired() {
        return Err(err);
    }
    loop {
        let deadline = footer_deadline.unwrap_or_else(|| watchdog.next_deadline());
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
            _ = tokio::time::sleep_until(deadline) => {
                if footer_deadline.is_some() {
                    return Ok(None);
                }
                if let Some(err) = watchdog.check_expired() {
                    return Err(err);
                }
                // The fired deadline was a heartbeat tick, not a hard budget:
                // gently tell the host we are still waiting and re-arm. If the
                // timer woke slightly early before the heartbeat tick elapsed,
                // loop back and re-arm rather than emitting a spurious timeout.
                if let Some((phase, waited_ms)) = watchdog.due_heartbeat() {
                    watchdog.mark_heartbeat_sent();
                    (on_stream)(StreamEvent::Waiting { phase, waited_ms });
                }
            }
            item = stream.next() => {
                return match item.transpose() {
                    Ok(ev) => Ok(ev),
                    // A transport failure after a semantic finish can only lose optional usage.
                    Err(EventStreamError::Transport(_)) if footer_deadline.is_some() => Ok(None),
                    Err(err) => Err(ProviderError::StreamInterrupted(match err {
                        EventStreamError::Utf8(_) => "invalid UTF-8 in SSE stream".into(),
                        EventStreamError::Parser(_) => "malformed SSE frame".into(),
                        EventStreamError::Transport(e) => format!("SSE read error: {}", e.without_url()),
                    })),
                };
            }
        }
    }
}

/// eventsource-stream has already reassembled transport chunks, UTF-8 and multi-line
/// data at this point. Dropping a malformed *event* can silently splice two tool deltas.
pub(super) fn sse_json(data: &str) -> Result<Value, ProviderError> {
    let value: Value = serde_json::from_str(data).map_err(|e| {
        ProviderError::StreamInterrupted(format!(
            "malformed SSE JSON at line {}, column {}; partial reply discarded",
            e.line(),
            e.column()
        ))
    })?;
    if !value.is_object() {
        return Err(ProviderError::StreamInterrupted(
            "expected an SSE JSON object; partial reply discarded".into(),
        ));
    }
    Ok(value)
}

// A gateway may echo headers in a JSON error, a plain-text proxy page, an SSE
// error object, or a transport diagnostic. Scrub before exposing either Debug
// fields or Display (the engine also sends these strings to its retry event sink).
fn redact_text(input: &str, ctx: &SendContext<'_>) -> String {
    static BEARER: OnceLock<Regex> = OnceLock::new();
    static LABELED: OnceLock<Regex> = OnceLock::new();
    static KEY: OnceLock<Regex> = OnceLock::new();
    let mut out = input.to_owned();
    for secret in ctx
        .api_key
        .into_iter()
        .chain(ctx.cfg.proxy_password.as_deref())
        .chain(ctx.cfg.custom_headers.iter().filter_map(|(k, v)| {
            let k = k.to_ascii_lowercase();
            ["auth", "key", "token", "secret", "cookie"]
                .iter()
                .any(|s| k.contains(s))
                .then_some(v.as_str())
        }))
    {
        if !secret.is_empty() {
            out = out.replace(secret, "[REDACTED]");
            if let Some((scheme, token)) = secret.split_once(' ') {
                if (scheme.eq_ignore_ascii_case("bearer") || scheme.eq_ignore_ascii_case("basic"))
                    && !token.trim().is_empty()
                {
                    out = out.replace(token.trim(), "[REDACTED]");
                }
            }
        }
    }
    let bearer = BEARER
        .get_or_init(|| Regex::new(r#"(?i)(\b(?:bearer|basic)[ \t]+)[^\s"'\\,;&<>}\]]+"#).unwrap());
    let labeled = LABELED.get_or_init(|| Regex::new(
        r#"(?i)((?:\b(?:x-goog-api-key|x-api-key|api[_ -]?key|access[_-]token|refresh[_-]token|authorization)|[?&]key)["']?\s*[:=]\s*["']?)(?:(?:bearer|basic)\s+)?[^\s"'\\,;&<>}\]]+"#
    ).unwrap());
    let key = KEY
        .get_or_init(|| Regex::new(r"\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[0-9A-Za-z_-]{12,})").unwrap());
    let out = labeled.replace_all(&out, "$1[REDACTED]");
    let out = bearer.replace_all(&out, "$1[REDACTED]");
    key.replace_all(&out, "[REDACTED]").into_owned()
}

/// Structured bodies can contain non-string credential fields and escaped nested
/// header dumps. Preserve the error envelope/code for retry classification.
fn redact_body(input: &str, ctx: &SendContext<'_>) -> String {
    fn scrub(v: &mut Value, ctx: &SendContext<'_>) {
        match v {
            Value::Object(map) => {
                for (name, mut value) in std::mem::take(map) {
                    if matches!(
                        name.to_ascii_lowercase().as_str(),
                        "authorization"
                            | "proxy-authorization"
                            | "api_key"
                            | "api-key"
                            | "apikey"
                            | "x-api-key"
                            | "x-goog-api-key"
                            | "access_token"
                            | "refresh_token"
                            | "bearer_token"
                    ) {
                        value = Value::String("[REDACTED]".into());
                    } else {
                        scrub(&mut value, ctx);
                    }
                    map.insert(redact_text(&name, ctx), value);
                }
            }
            Value::Array(arr) => arr.iter_mut().for_each(|v| scrub(v, ctx)),
            Value::String(s) => *s = redact_text(s, ctx),
            _ => {}
        }
    }
    if input.len() > MAX_ERROR_BYTES {
        return "oversized provider diagnostic omitted".into();
    }
    if let Ok(mut json) = serde_json::from_str::<Value>(input) {
        scrub(&mut json, ctx);
        json.to_string()
    } else {
        redact_text(input, ctx)
    }
}

pub(super) fn redact_error(mut error: ProviderError, ctx: &SendContext<'_>) -> ProviderError {
    match &mut error {
        ProviderError::StreamFailure { body, code, .. } => {
            *body = redact_body(body, ctx);
            if let Some(c) = code {
                *c = redact_text(c, ctx);
            }
        }
        ProviderError::HttpStatus { body, .. } => *body = redact_body(body, ctx),
        ProviderError::StreamInterrupted(body)
        | ProviderError::RequestEncoding(body)
        | ProviderError::Network { message: body, .. } => *body = redact_text(body, ctx),
        ProviderError::Cancelled => {}
    }
    error
}
