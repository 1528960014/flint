//! Offline wire tests. Exercise the real session retry loop and native adapters
//! against a scripted HTTP/1.1 server; no vendor services or environment keys.
use super::*;
use crate::ports::EventSinkPort;
use crate::providers::{ResponseStatus, StreamEvent, StreamWaitPhase};
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, Response};
use axum::routing::post;
use axum::{Json, Router};
use futures_util::stream;
use std::collections::VecDeque;
use std::convert::Infallible;
use std::sync::Mutex;
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const KINDS: [ProviderKind; 4] = [
    ProviderKind::OpenAiChat,
    ProviderKind::OpenAiResponses,
    ProviderKind::Anthropic,
    ProviderKind::GeminiNative,
];

#[test]
fn provider_user_message_preserves_note_and_user_boundaries() {
    let user = "  原文\nnext line  ";
    let parts = ["note one", "第二条", user].map(|text| json!({"type":"input_text", "text":text}));
    for kind in KINDS {
        let provider = Provider::new(kind);
        let msg = provider.user_message(&parts);
        assert_eq!(msg["role"], "user");
        match kind {
            ProviderKind::OpenAiChat => {
                assert_eq!(msg["content"], format!("note one\n\n第二条\n\n{user}"));
                assert_eq!(provider.user_message(&parts[2..])["content"], user);
            }
            ProviderKind::OpenAiResponses => assert_eq!(msg["content"], json!(parts)),
            ProviderKind::Anthropic => assert_eq!(msg["content"], json!([
                {"type":"text", "text":"note one"}, {"type":"text", "text":"第二条"},
                {"type":"text", "text":user}
            ])),
            ProviderKind::GeminiNative => assert_eq!(msg["parts"], json!([
                {"text":"note one"}, {"text":"第二条"}, {"text":user}
            ])),
        }
    }
}

#[test]
fn chat_multimodal_keeps_notes_user_and_image_in_order() {
    let msg = Provider::new(ProviderKind::OpenAiChat).user_message(&[
        json!({"type":"input_text", "text":"note"}),
        json!({"type":"input_text", "text":"question"}),
        json!({"type":"input_image", "image_url":"data:image/png;base64,AA=="}),
    ]);
    assert_eq!(msg["content"], json!([
        {"type":"text", "text":"note"},
        {"type":"text", "text":"question"},
        {"type":"image_url", "image_url":{"url":"data:image/png;base64,AA=="}}
    ]));
}

struct Reply {
    response: Response<Body>,
    header_delay: Duration,
}

impl Reply {
    fn new(status: u16, ct: &str, body: Body) -> Self {
        Self {
            response: Response::builder()
                .status(status)
                .header("content-type", ct)
                .body(body)
                .unwrap(),
            header_delay: Duration::ZERO,
        }
    }
    fn json(status: u16, val: Value) -> Self {
        Self::new(status, "application/json", Body::from(val.to_string()))
    }
    fn header(mut self, key: &'static str, value: &str) -> Self {
        self.response
            .headers_mut()
            .insert(key, value.parse().unwrap());
        self
    }
    fn sse(wire: String) -> Self {
        // Force distinct HTTP body frames, including a split *inside* a multibyte
        // scalar and one in the SSE field prefix. CRLF, comments and empty data
        // records are handled by the same parser used in production.
        let wire = format!("\u{feff}: heartbeat\r\n\r\ndata:\r\n\r\n{wire}");
        let mut offsets = vec![0, 1, 2, wire.find('\r').unwrap() + 1, wire.len()];
        if let Some(i) = wire.find("data: {") {
            offsets.push(i + 4);
        }
        if let Some((i, _)) = wire.char_indices().skip(1).find(|(_, c)| !c.is_ascii()) {
            offsets.push(i + 1);
        }
        offsets.sort_unstable();
        offsets.dedup();
        let chunks = offsets
            .windows(2)
            .map(|w| Ok::<_, Infallible>(Bytes::copy_from_slice(&wire.as_bytes()[w[0]..w[1]])))
            .collect::<Vec<_>>();
        Self::new(
            200,
            "text/event-stream",
            Body::from_stream(stream::iter(chunks)),
        )
    }
}

struct Mock {
    url: String,
    requests: Arc<Mutex<Vec<Value>>>,
    server: tokio::task::JoinHandle<()>,
}

impl Mock {
    async fn start(script: Vec<Reply>) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let script = Arc::new(Mutex::new(VecDeque::from(script)));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = requests.clone();
        let app = Router::new().fallback(post(move |Json(body): Json<Value>| {
            let seen = seen.clone();
            let script = script.clone();
            async move {
                seen.lock().unwrap().push(body);
                let reply = script.lock().unwrap().pop_front().unwrap_or_else(|| {
                    Reply::json(418, json!({"error":"unexpected extra request"}))
                });
                if !reply.header_delay.is_zero() {
                    tokio::time::sleep(reply.header_delay).await;
                }
                reply.response
            }
        }));
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        Self {
            url,
            requests,
            server,
        }
    }

    fn bodies(&self) -> Vec<Value> {
        self.requests.lock().unwrap().clone()
    }
}
impl Drop for Mock {
    fn drop(&mut self) {
        self.server.abort();
    }
}

#[derive(Default)]
struct Events(Mutex<Vec<KernelEvent>>);
impl EventSinkPort for Events {
    fn emit(&self, event: KernelEvent) {
        self.0.lock().unwrap().push(event);
    }
}

fn config(kind: ProviderKind, mock: &Mock) -> KernelConfig {
    KernelConfig {
        provider: kind,
        api_base: mock.url.clone(),
        request_url: Some(format!("{}/wire", mock.url)),
        api_key: Some("local-test-credential".into()),
        model: match kind {
            ProviderKind::Anthropic => "claude-sonnet-4-6",
            ProviderKind::GeminiNative => "gemini-2.5-flash",
            _ => "gpt-6-astra",
        }
        .into(),
        request_max_retries: 0,
        stream_max_retries: 0,
        ..Default::default()
    }
}

fn session_with_events(cfg: KernelConfig, events: Arc<dyn EventSinkPort>) -> KernelSession {
    let mut ports = HostPorts::local_default(cfg.workdir.clone());
    ports.events = events;
    KernelSession::open_ephemeral("wire-session", "test", "system", cfg, ports, vec![]).unwrap()
}

fn session(cfg: KernelConfig) -> (KernelSession, Arc<Events>) {
    let events = Arc::new(Events::default());
    (session_with_events(cfg, events.clone()), events)
}

async fn call(sess: &mut KernelSession) -> Result<NormalizedResponse, KernelCallError> {
    let items = [Provider::new(sess.config.provider)
        .user_message(&[json!({"type":"input_text","text":"unchanged input"})])];
    let tools = [json!({"type":"function","name":"probe","parameters":{"type":"object"}})];
    sess.call_model_with_retry(
        "keep this prompt",
        &items,
        &tools,
        CancellationToken::new(),
        Some(("wire-turn", 1)),
    )
    .await
}

fn event(v: Value) -> String {
    let multiline = serde_json::to_string_pretty(&v)
        .unwrap()
        .replace('\n', "\r\ndata: ");
    format!("data: {multiline}\r\n\r\n")
}

fn text_json(kind: ProviderKind, s: &str) -> Value {
    match kind {
        ProviderKind::OpenAiChat => {
            json!({"choices":[{"message":{"role":"assistant","content":s},"finish_reason":"stop"}]})
        }
        ProviderKind::OpenAiResponses => {
            json!({"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":s}]}]})
        }
        ProviderKind::Anthropic => {
            json!({"content":[{"type":"text","text":s}],"stop_reason":"end_turn"})
        }
        ProviderKind::GeminiNative => {
            json!({"candidates":[{"content":{"parts":[{"text":s}]},"finishReason":"STOP"}]})
        }
    }
}

fn text_wire(kind: ProviderKind, s: &str, terminal: bool) -> String {
    let (mut prefix, end) = match kind {
        ProviderKind::OpenAiChat => (
            event(json!({"choices":[{"delta":{"content":s}}]})),
            event(json!({"choices":[{"delta":{},"finish_reason":"stop"}]}))
                + "data: [DONE]\r\n\r\n",
        ),
        ProviderKind::OpenAiResponses => (
            event(json!({"type":"response.output_text.delta","delta":s})),
            event(json!({"type":"response.completed","response":text_json(kind,s)})),
        ),
        ProviderKind::Anthropic => (
            event(json!({"type":"message_start","message":{}}))
                + &event(
                    json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                )
                + &event(
                    json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":s}}),
                ),
            event(json!({"type":"content_block_stop","index":0}))
                + &event(json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}))
                + &event(json!({"type":"message_stop"})),
        ),
        ProviderKind::GeminiNative => (
            event(json!({"candidates":[{"content":{"parts":[{"text":s}]}}]})),
            event(json!({"candidates":[{"finishReason":"STOP"}]})),
        ),
    };
    if terminal {
        prefix.push_str(&end);
    }
    prefix
}

fn ok(kind: ProviderKind) -> Reply {
    Reply::json(200, text_json(kind, "ok"))
}

#[tokio::test]
async fn rejected_tier_is_the_only_wire_change_and_is_remembered_per_session_route() {
    for kind in KINDS[..2].iter().copied() {
        for (status, diagnostic) in [
            (
                400,
                json!({"error":{"message":"unknown field service_tier"}}),
            ),
            (
                422,
                json!({"error":{"message":"invalid value for service_tier"}}),
            ),
            (
                422,
                json!({"detail":[{"loc":["body","service_tier"],"msg":"Extra inputs are not permitted","type":"extra_forbidden"}]}),
            ),
        ] {
            let mock = Mock::start(vec![
                Reply::json(status, diagnostic),
                ok(kind),
                ok(kind),
                ok(kind),
                ok(kind),
                ok(kind),
            ])
            .await;
            let mut cfg = config(kind, &mock);
            cfg.service_tier = Some("priority".into());
            cfg.request_extra = json!({"service_tier":"priority","vendor_option":{"x":3}})
                .as_object()
                .cloned();
            let (mut sess, events) = session(cfg.clone());
            call(&mut sess).await.unwrap();
            call(&mut sess).await.unwrap();
            let route = sess
                .config
                .request_url
                .replace(format!("{}/other-route", mock.url));
            call(&mut sess).await.unwrap();
            sess.config.request_url = route;
            call(&mut sess).await.unwrap();
            call(&mut session(cfg).0).await.unwrap();
            let b = mock.bodies();
            assert_eq!(b.len(), 6);
            assert_eq!(b[0]["service_tier"], "priority");
            let mut stripped = b[0].clone();
            stripped.as_object_mut().unwrap().remove("service_tier");
            assert_eq!(
                b,
                vec![
                    b[0].clone(),
                    stripped.clone(),
                    stripped.clone(),
                    b[0].clone(),
                    stripped,
                    b[0].clone()
                ]
            );
            assert!(!events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, KernelEvent::Retry { .. })));
        }
    }
}

#[tokio::test]
async fn rejected_catalog_field_is_not_reapplied_on_retry_or_next_turn() {
    let kind = ProviderKind::OpenAiChat;
    for status in [400, 422] {
        let mock = Mock::start(vec![
            Reply::json(
                status,
                json!({"error":{"param":"reasoning_effort","code":"unsupported_parameter"}}),
            ),
            ok(kind),
            ok(kind),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.catalog_request = Some(crate::config::CatalogRequestPolicy::new(|body, effort| {
            body["reasoning_effort"] = json!(effort.unwrap_or("medium"));
            Ok(())
        }));
        cfg.reasoning_effort = Some("max".into());
        let (mut session, _) = session(cfg);
        call(&mut session).await.unwrap();
        session.config.reasoning_effort = Some("low".into());
        call(&mut session).await.unwrap();
        let bodies = mock.bodies();
        let mut stripped = bodies[0].clone();
        assert_eq!(
            stripped.as_object_mut().unwrap().remove("reasoning_effort"),
            Some(json!("max"))
        );
        assert_eq!(bodies[1..], [stripped.clone(), stripped]);
    }
}

#[tokio::test]
async fn anthropic_effort_uses_supported_adaptive_values_only() {
    let kind = ProviderKind::Anthropic;
    for (model, effort, expected) in [
        ("claude-opus-4-6", "max", Some("max")),
        ("gw/claude-opus-4-6", " XHIGH ", Some("high")),
        ("claude-opus-4-7", "xhigh", Some("xhigh")),
        ("claude-sonnet-4-6", "max", Some("high")),
        ("claude-sonnet-4-6", "low", Some("low")),
        ("claude-sonnet-4-6", "medium", Some("medium")),
        ("claude-opus-4-6", " NONE ", None),
        ("claude-opus-4-6", "Off", None),
        ("claude-opus-4-6", "unknown", None),
        ("claude-haiku-4-5", "max", None),
        ("claude-3-7-sonnet", "xhigh", None),
        ("opaque-gateway-model", "high", None),
    ] {
        let mock = Mock::start(vec![ok(kind)]).await;
        let mut cfg = config(kind, &mock);
        cfg.model = model.into();
        cfg.reasoning_effort = Some(effort.into());
        call(&mut session(cfg).0).await.unwrap();
        let b = &mock.bodies()[0];
        assert_eq!(
            b.pointer("/output_config/effort").and_then(Value::as_str),
            expected,
            "{model} {effort}"
        );
        assert_eq!(
            b.pointer("/thinking/type").and_then(Value::as_str),
            expected.map(|_| "adaptive")
        );
        if expected.is_none() {
            assert!(b.get("thinking").is_none() && b.get("output_config").is_none());
        }
    }
}

#[tokio::test]
async fn gemini_thinking_levels_and_budgets_stay_in_family_and_output_limits() {
    let kind = ProviderKind::GeminiNative;
    for (model, effort, limit, expected) in [
        (
            "gemini-2.5-flash",
            "max",
            None,
            Some(json!({"includeThoughts":true,"thinkingBudget":24576})),
        ),
        (
            "models/gemini-2.5-pro",
            "xhigh",
            None,
            Some(json!({"includeThoughts":true,"thinkingBudget":32768})),
        ),
        (
            "gemini-2.5-pro",
            "off",
            None,
            Some(json!({"includeThoughts":false,"thinkingBudget":128})),
        ),
        (
            "gemini-2.5-flash-lite",
            "NONE",
            None,
            Some(json!({"includeThoughts":false,"thinkingBudget":0})),
        ),
        (
            "gemini-2.5-flash",
            "high",
            Some(1024),
            Some(json!({"includeThoughts":true,"thinkingBudget":1024})),
        ),
        ("gemini-2.5-pro", "high", Some(64), None),
        (
            "gemini-3-pro-preview",
            "medium",
            None,
            Some(json!({"includeThoughts":true,"thinkingLevel":"LOW"})),
        ),
        (
            "gemini-3.1-pro-preview",
            " medium ",
            None,
            Some(json!({"includeThoughts":true,"thinkingLevel":"MEDIUM"})),
        ),
        (
            "gemini-3.1-pro-preview",
            "off",
            None,
            Some(json!({"includeThoughts":false,"thinkingLevel":"LOW"})),
        ),
        (
            "gemini-3-flash-preview",
            "none",
            None,
            Some(json!({"includeThoughts":false,"thinkingLevel":"MINIMAL"})),
        ),
        (
            "gemini-3-flash-preview",
            "MAX",
            None,
            Some(json!({"includeThoughts":true,"thinkingLevel":"HIGH"})),
        ),
        ("gemini-3-pro-image-preview", "high", None, None),
        ("gemini-2.0-flash", "max", None, None),
        ("gateway-alias", "xhigh", None, None),
        ("gemini-2.5-flash", "unknown", None, None),
    ] {
        let mock = Mock::start(vec![ok(kind)]).await;
        let mut cfg = config(kind, &mock);
        cfg.model = model.into();
        cfg.reasoning_effort = Some(effort.into());
        cfg.max_output_tokens = limit;
        call(&mut session(cfg).0).await.unwrap();
        assert_eq!(
            mock.bodies()[0].pointer("/generationConfig/thinkingConfig"),
            expected.as_ref(),
            "{model} {effort}"
        );
    }
}

#[tokio::test]
async fn successive_rejections_remove_one_sent_field_per_attempt_even_when_extras_set_it() {
    for kind in KINDS[..2].iter().copied() {
        let field = if kind == ProviderKind::OpenAiChat {
            "stream_options"
        } else {
            "reasoning"
        };
        let mock = Mock::start(vec![
            Reply::json(422, json!({"error":{"message":format!("unsupported parameter: '{field}'")}})),
            Reply::json(400, json!({"error":{"code":"unsupported_value","param":"service_tier","message":"expected default"}})),
            ok(kind), ok(kind),
        ]).await;
        let mut cfg = config(kind, &mock);
        cfg.request_extra = Some(serde_json::Map::from_iter([
            (field.to_owned(), json!({"keep":1})),
            ("service_tier".into(), json!("priority")),
        ]));
        let (mut sess, _) = session(cfg);
        call(&mut sess).await.unwrap();
        call(&mut sess).await.unwrap();
        let b = mock.bodies();
        let mut expected = b[0].clone();
        assert!(expected.as_object_mut().unwrap().remove(field).is_some());
        assert_eq!(b[1], expected);
        assert!(expected
            .as_object_mut()
            .unwrap()
            .remove("service_tier")
            .is_some());
        assert_eq!(b[2], expected);
        assert_eq!(b[3], expected);
    }
}

#[tokio::test]
async fn retryable_http_statuses_back_off_and_respect_all_retry_after_sources() {
    for kind in KINDS {
        let mock = Mock::start(vec![
            Reply::json(
                429,
                json!({"error":{"message":"throttled","retry_after_ms":99999}}),
            )
            .header("retry-after", "0.01"),
            Reply::json(502, json!({"error":"bad gateway"})),
            Reply::json(503, json!({"error":"unavailable"}))
                .header("retry-after", "Wed, 21 Oct 2015 07:28:00 GMT"),
            Reply::json(529, json!({"error":{"retry_after_ms":2}})),
            ok(kind),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.request_max_retries = 4;
        let (mut sess, events) = session(cfg);
        call(&mut sess).await.unwrap();
        let events = events.0.lock().unwrap();
        let retries: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                KernelEvent::Retry {
                    status,
                    wait_s,
                    attempt,
                    max_retries,
                    layer,
                    ..
                } => Some((
                    status.unwrap(),
                    *wait_s,
                    *attempt,
                    *max_retries,
                    layer.as_str(),
                )),
                _ => None,
            })
            .collect();
        assert_eq!(
            retries,
            vec![
                (429, 0.01, 1, Some(4), "request"),
                (502, 0.5, 2, Some(4), "request"),
                (503, 0.0, 3, Some(4), "request"),
                (529, 0.002, 4, Some(4), "request")
            ]
        );
        assert_eq!(mock.bodies().len(), 5);
    }
}

#[tokio::test]
async fn retry_after_header_on_embedded_errors_beats_the_body_hint() {
    for kind in KINDS {
        let err = json!({"code":"busy","status":"UNAVAILABLE","retry_after_ms":60000});
        for first in [
            Reply::sse(event(embedded_error(kind, &err))),
            Reply::json(200, json!({"error":err})),
        ] {
            let mock = Mock::start(vec![first.header("retry-after", "0"), ok(kind)]).await;
            let mut cfg = config(kind, &mock);
            cfg.stream_max_retries = 1;
            cfg.retry_budget_s = Some(0.0);
            let (mut sess, events) = session(cfg);
            call(&mut sess).await.unwrap();
            assert!(events.0.lock().unwrap().iter().any(|e| matches!(e, KernelEvent::Retry { layer, wait_s, .. } if layer == "stream" && *wait_s == 0.0)));
        }
    }
}

#[tokio::test]
async fn native_usage_distinguishes_missing_receipts_and_reported_cache_zero() {
    for kind in KINDS {
        let absent = text_json(kind, "ok");
        let mut reported = absent.clone();
        match kind {
            ProviderKind::OpenAiChat => reported["usage"] = json!({
                "prompt_tokens":7,"completion_tokens":4,"total_tokens":11,
                "prompt_tokens_details":{"cached_tokens":0}
            }),
            ProviderKind::OpenAiResponses => reported["usage"] = json!({
                "input_tokens":7,"output_tokens":4,"total_tokens":11,
                "input_tokens_details":{"cached_tokens":0}
            }),
            ProviderKind::Anthropic => reported["usage"] = json!({
                "input_tokens":5,"cache_creation_input_tokens":2,"cache_read_input_tokens":0,"output_tokens":4
            }),
            ProviderKind::GeminiNative => reported["usageMetadata"] = json!({
                "promptTokenCount":7,"candidatesTokenCount":3,"thoughtsTokenCount":1,
                "totalTokenCount":11,"cachedContentTokenCount":0
            }),
        }
        let mock = Mock::start(vec![Reply::json(200, absent), Reply::json(200, reported)]).await;
        let (mut session, _) = session(config(kind, &mock));
        let usage = call(&mut session).await.unwrap().usage;
        assert_eq!(usage.total_tokens, None, "{kind}");
        assert!(!usage.cached_tokens_available, "{kind}");
        let usage = call(&mut session).await.unwrap().usage;
        assert_eq!((usage.input_tokens, usage.output_tokens, usage.total_tokens), (7, 4, Some(11)), "{kind}");
        assert_eq!((usage.cached_tokens, usage.cached_tokens_available), (0, true), "{kind}");
    }
}

#[tokio::test]
async fn only_usage_is_consumed_after_finish_without_waiting_for_proxy_close() {
    use futures_util::StreamExt;
    for (kind, wire) in [
        (
            ProviderKind::OpenAiChat,
            event(json!({"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}))
                + &event(
                    json!({"choices":[{"delta":{"content":"late"}}],"usage":{"completion_tokens":23}}),
                ),
        ),
        (
            ProviderKind::GeminiNative,
            event(text_json(ProviderKind::GeminiNative, "done"))
                + &event(
                    json!({"candidates":[{"content":{"parts":[{"text":"late"}]}}],"usageMetadata":{"candidatesTokenCount":23}}),
                ),
        ),
    ] {
        let body = Body::from_stream(
            stream::iter([Ok::<_, Infallible>(Bytes::from(wire))]).chain(stream::pending()),
        );
        let mock = Mock::start(vec![Reply::new(200, "text/event-stream", body)]).await;
        let result = tokio::time::timeout(
            Duration::from_secs(4),
            call(&mut session(config(kind, &mock)).0),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(Provider::new(kind).digest(&result, true).2, "done");
        assert_eq!(result.usage.output_tokens, 23);
        assert_eq!(mock.bodies().len(), 1);
    }
}

#[tokio::test]
async fn responses_partial_done_items_do_not_replace_an_authoritative_final_snapshot() {
    let kind = ProviderKind::OpenAiResponses;
    let mut final_response = text_json(kind, "final text");
    final_response["output"]
        .as_array_mut()
        .unwrap()
        .push(tool_snapshot(kind, Some(json!("{}")), false)["output"][0].clone());
    let done = event(
        json!({"type":"response.output_item.done","output_index":0,"item":text_json(kind,"earlier text")["output"][0]}),
    );
    let mock = Mock::start(vec![Reply::sse(
        done + &event(json!({"type":"response.completed","response":final_response})),
    )])
    .await;
    let resp = call(&mut session(config(kind, &mock)).0).await.unwrap();
    let (_, calls, text) = Provider::new(kind).digest(&resp, true);
    assert_eq!(text, "final text");
    assert_eq!(calls.len(), 1);
    assert!(calls[0].invalid.is_none());
}

#[tokio::test]
async fn oversized_and_stalled_proxy_error_bodies_preserve_status_not_partial_secrets() {
    use futures_util::StreamExt;
    let kind = ProviderKind::GeminiNative;
    for body in [
        Body::from(format!("secret-prefix{}", "x".repeat(65536))),
        Body::from_stream(
            stream::iter([Ok::<_, Infallible>(Bytes::from_static(b"secret-prefix"))])
                .chain(stream::pending()),
        ),
    ] {
        let mock = Mock::start(vec![Reply::new(502, "text/plain", body)]).await;
        let mut cfg = config(kind, &mock);
        cfg.stream_idle_timeout_ms = 1000;
        cfg.stream_first_byte_timeout_ms = 1000;
        let result = tokio::time::timeout(Duration::from_secs(5), call(&mut session(cfg).0))
            .await
            .unwrap();
        assert!(
            matches!(result, Err(KernelCallError::Model(e)) if e.status == 502 && !e.body.contains("secret-prefix"))
        );
    }
}

#[tokio::test]
async fn oversized_hints_budgets_permanent_errors_and_cancellation_do_not_replay() {
    let kind = ProviderKind::OpenAiResponses;
    for (status, body, hint, retries, budget) in [
        (503, json!({"error":"busy"}), "1e300", 4, None),
        (529, json!({"error":"busy"}), "120", 4, Some(0.5)),
        (
            429,
            json!({"error":{"code":"insufficient_quota"}}),
            "0",
            4,
            None,
        ),
        (403, json!({"error":"denied"}), "0", 4, None),
        (502, json!({"error":"busy"}), "0", 0, None),
    ] {
        let mock = Mock::start(vec![Reply::json(status, body).header("retry-after", hint)]).await;
        let mut cfg = config(kind, &mock);
        cfg.request_max_retries = retries;
        cfg.retry_budget_s = budget;
        assert!(
            matches!(call(&mut session(cfg).0).await, Err(KernelCallError::Model(e)) if e.status == status)
        );
        assert_eq!(mock.bodies().len(), 1);
    }
    let mock = Mock::start(vec![
        Reply::json(503, json!({})).header("retry-after", "120")
    ])
    .await;
    let mut cfg = config(kind, &mock);
    cfg.request_max_retries = 2;
    let (mut sess, events) = session(cfg);
    let cancel = CancellationToken::new();
    let wait_retry = async {
        loop {
            if events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, KernelEvent::Retry { .. }))
            {
                cancel.cancel();
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(
            sess.call_model_with_retry("test", &[], &[], cancel.clone(), Some(("wire-turn", 1))),
            wait_retry
        )
    })
    .await
    .unwrap();
    assert!(matches!(result, Err(KernelCallError::Cancelled)));
    assert_eq!(mock.bodies().len(), 1);
}

#[test]
fn retry_after_accepts_http_date_delta_and_ms_but_not_invalid_numbers() {
    let mut h = HeaderMap::new();
    h.insert("retry-after-ms", "350".parse().unwrap());
    for bad in ["NaN", "-1", "inf", "n/a"] {
        h.insert("retry-after", bad.parse().unwrap());
        assert_eq!(crate::providers::parse_retry_after(&h), Some(0.35));
    }
    let date = (chrono::Utc::now() + chrono::Duration::minutes(5))
        .format("%a, %d %b %Y %H:%M:%S GMT")
        .to_string();
    h.insert("retry-after", date.parse().unwrap());
    assert!((295.0..=301.0).contains(&crate::providers::parse_retry_after(&h).unwrap()));
}

#[tokio::test]
async fn stalled_forward_proxy_times_out_before_headers_and_retry_recovers() {
    // The mock is an actual forward proxy for an unresolvable HTTP origin.
    // If routing is accidentally bypassed, no success response can be obtained.
    let cases = KINDS.map(|kind| async move {
        let mut stalled = ok(kind);
        stalled.header_delay = Duration::from_secs(30);
        let mock = Mock::start(vec![stalled, ok(kind)]).await;
        let mut cfg = config(kind, &mock);
        cfg.request_url = Some("http://model.invalid/wire".into());
        cfg.proxy_url = Some(mock.url.clone());
        cfg.stream_idle_timeout_ms = 1000;
        // The stalled proxy is a TTFT failure: headers never arrive.
        cfg.stream_first_byte_timeout_ms = 1000;
        cfg.request_max_retries = 1;
        let (mut sess, _) = session(cfg);
        tokio::time::timeout(Duration::from_secs(8), call(&mut sess))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(mock.bodies().len(), 2, "{kind}");
    });
    futures_util::future::join_all(cases).await;
}

fn first_stream_event(kind: ProviderKind) -> Value {
    // One semantic-progress event per wire, then silence: the phase flips to
    // mid-stream idle right after the first event is processed.
    match kind {
        ProviderKind::OpenAiChat => json!({"choices":[{"delta":{"content":"hi"}}]}),
        ProviderKind::OpenAiResponses => json!({"type":"response.output_text.delta","delta":"hi"}),
        ProviderKind::Anthropic => json!({"type":"message_start","message":{}}),
        ProviderKind::GeminiNative => json!({"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}),
    }
}

#[tokio::test]
async fn silent_streams_emit_wait_heartbeats_and_fail_with_phase_specific_diagnosis() {
    use futures_util::StreamExt;
    // TTFT phase: headers arrive immediately, but no SSE event ever does.
    // Every provider must heartbeat (FirstByte) and then fail fast with the
    // explicit gateway/quota diagnosis instead of idling.
    for kind in KINDS {
        let mock = Mock::start(vec![Reply::new(
            200,
            "text/event-stream",
            Body::from_stream(stream::pending::<Result<Bytes, Infallible>>()),
        )])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.stream_first_byte_timeout_ms = 1_000;
        cfg.stream_heartbeat_ms = 150;
        cfg.stream_max_retries = 0; // Direct delivery: heartbeats reach the sink
        let (mut sess, events) = session(cfg);
        let result = tokio::time::timeout(Duration::from_secs(5), call(&mut sess)).await.unwrap();
        assert!(
            matches!(result, Err(KernelCallError::Model(ref e))
                if e.body.contains("first-byte timeout") && e.body.contains("quota")),
            "{kind}: {result:?}"
        );
        let heartbeats = events
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    KernelEvent::Stream(StreamEvent::Waiting {
                        phase: StreamWaitPhase::FirstByte,
                        waited_ms: 150..=1_100,
                    })
                )
            })
            .count();
        assert!(heartbeats >= 3, "kind={kind} heartbeats={heartbeats}");
    }

    // Mid-stream idle phase: one semantic event arrives, then the stream goes
    // silent. The diagnosis must switch to the mid-stream idle timeout.
    for kind in KINDS {
        let wire = event(first_stream_event(kind));
        let mock = Mock::start(vec![Reply::new(
            200,
            "text/event-stream",
            Body::from_stream(
                stream::iter([Ok::<_, Infallible>(Bytes::from(wire))]).chain(stream::pending()),
            ),
        )])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.stream_first_byte_timeout_ms = 10_000;
        cfg.stream_idle_timeout_ms = 1_000;
        cfg.stream_heartbeat_ms = 150;
        cfg.stream_max_retries = 0;
        let (mut sess, events) = session(cfg);
        let result = tokio::time::timeout(Duration::from_secs(5), call(&mut sess)).await.unwrap();
        assert!(
            matches!(result, Err(KernelCallError::Model(ref e))
                if e.body.contains("stalled without meaningful progress")
                    && e.body.contains("mid-stream idle timeout")),
            "{kind}: {result:?}"
        );
        let heartbeats = events
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| {
                matches!(
                    e,
                    KernelEvent::Stream(StreamEvent::Waiting {
                        phase: StreamWaitPhase::MidStreamIdle,
                        waited_ms: 150..=1_100,
                    })
                )
            })
            .count();
        assert!(heartbeats >= 3, "kind={kind} heartbeats={heartbeats}");
    }
}

fn embedded_error(kind: ProviderKind, diagnostic: &Value) -> Value {
    match kind {
        ProviderKind::OpenAiResponses => {
            json!({"type":"response.failed","response":{"error":diagnostic}})
        }
        ProviderKind::Anthropic => json!({"type":"error","error":diagnostic}),
        _ => json!({"error":diagnostic}),
    }
}

#[tokio::test]
async fn echoed_credentials_are_absent_from_http_stream_unary_and_retry_diagnostics() {
    let secrets = [
        "local-test-credential",
        "upstream-opaque-token",
        "vendor-custom-token",
        "foreign-api-value",
        "query-secret-value",
        "sk-fixture-other",
        "foreign-header-secret",
    ];
    let diagnostic = json!({"code":"busy", "status":"UNAVAILABLE",
        "debug":{"local-test-credential":1, "x-api-key":"foreign-header-secret"}, "message":
        "local-test-credential; bEaReR upstream-opaque-token; vendor-custom-token; x-goog-api-key=foreign-api-value; https://gateway.invalid/?key=query-secret-value; sk-fixture-other"});
    for kind in KINDS {
        for final_reply in [
            Reply::json(401, json!({"error":diagnostic})),
            Reply::sse(event(embedded_error(kind, &diagnostic))),
            Reply::json(200, json!({"error":diagnostic})),
        ] {
            let mock = Mock::start(vec![
                Reply::json(503, json!({"error":diagnostic})).header("retry-after", "0"),
                final_reply,
            ])
            .await;
            let mut cfg = config(kind, &mock);
            cfg.request_max_retries = 1;
            cfg.custom_headers
                .insert("X-Auth-Token".into(), "vendor-custom-token".into());
            let (mut sess, events) = session(cfg);
            let err = call(&mut sess).await.unwrap_err();
            let message = format!("{err:?} {:?}", events.0.lock().unwrap());
            for secret in secrets {
                assert!(!message.contains(secret), "credential in {kind} diagnostic");
            }
            assert!(message.contains("[REDACTED]"));
            assert!(message.contains("busy"));
        }
    }
}

#[tokio::test]
async fn unrelated_errors_and_absent_fields_do_not_negotiate() {
    for kind in KINDS[..2].iter().copied() {
        for (status, diagnostic, tier) in [
            (
                400,
                json!({"error":{"param":"messages","message":"invalid input"},"request":{"service_tier":"priority"}}),
                true,
            ),
            (
                422,
                json!({"detail":[{"loc":["body","tools",0,"service_tier"],"msg":"unknown field service_tier"}]}),
                true,
            ),
            (
                401,
                json!({"error":{"message":"unknown field service_tier"}}),
                true,
            ),
            (
                422,
                json!({"error":{"message":"unknown field service_tier"}}),
                false,
            ),
        ] {
            let mock = Mock::start(vec![Reply::json(status, diagnostic), ok(kind)]).await;
            let mut cfg = config(kind, &mock);
            cfg.service_tier = tier.then(|| "priority".into());
            let (mut sess, _) = session(cfg);
            assert!(call(&mut sess).await.is_err());
            call(&mut sess).await.unwrap();
            let b = mock.bodies();
            assert_eq!(b.len(), 2);
            assert_eq!(b[0], b[1]);
        }
    }
}

fn tool_snapshot(kind: ProviderKind, args: Option<Value>, cut: bool) -> Value {
    let mut v = match kind {
        ProviderKind::OpenAiChat => {
            json!({"choices":[{"message":{"tool_calls":[{"id":"t","type":"function","function":{"name":"probe"}}]},
            "finish_reason": if cut {"length"} else {"tool_calls"}}]})
        }
        ProviderKind::OpenAiResponses => {
            json!({"status":if cut {"incomplete"} else {"completed"}, "output":[
            {"type":"function_call","call_id":"t","name":"probe"}]})
        }
        ProviderKind::Anthropic => {
            json!({"content":[{"type":"tool_use","id":"t","name":"probe"}],"stop_reason":if cut {"max_tokens"} else {"tool_use"}})
        }
        ProviderKind::GeminiNative => {
            json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"probe","id":"t"}}]},
            "finishReason": if cut {"MAX_TOKENS"} else {"STOP"}}]})
        }
    };
    if let Some(args) = args {
        match kind {
            ProviderKind::OpenAiChat => {
                v["choices"][0]["message"]["tool_calls"][0]["function"]["arguments"] = args
            }
            ProviderKind::OpenAiResponses => v["output"][0]["arguments"] = args,
            ProviderKind::Anthropic => v["content"][0]["input"] = args,
            ProviderKind::GeminiNative => {
                v["candidates"][0]["content"]["parts"][0]["functionCall"]["args"] = args
            }
        }
    }
    v
}

fn tool_wire(kind: ProviderKind, raw: &str, cut: bool) -> String {
    let (first, rest) = raw.split_at(1); // starts with '{' or '['
    match kind {
        ProviderKind::OpenAiChat => {
            event(
                json!({"choices":[{"delta":{"tool_calls":[{"id":"t","function":{"name":"probe","arguments":first}}]}}]}),
            ) + &event(
                json!({"choices":[{"delta":{"tool_calls":[{"function":{"arguments":rest}}]},"finish_reason":if cut {"length"} else {"tool_calls"}}]}),
            ) + "data: [DONE]\r\n\r\n"
        }
        ProviderKind::OpenAiResponses => {
            let snapshot = tool_snapshot(kind, Some(json!(raw)), cut);
            event(
                json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","id":"f"}}),
            ) + &event(json!({"type":"response.function_call_arguments.delta","delta":first}))
                + &event(json!({"type":"response.function_call_arguments.delta","delta":rest}))
                + &event(
                    json!({"type":"response.output_item.done","output_index":0,"item":snapshot["output"][0]}),
                )
                + &event(
                    json!({"type":if cut {"response.incomplete"} else {"response.completed"},"response":{"status":snapshot["status"]}}),
                )
        }
        ProviderKind::Anthropic => {
            event(
                json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"probe","input":{}}}),
            ) + &event(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":first}}),
            ) + &event(
                json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":rest}}),
            ) + &event(json!({"type":"content_block_stop","index":0}))
                + &event(
                    json!({"type":"message_delta","delta":{"stop_reason":if cut {"max_tokens"} else {"tool_use"}}}),
                )
                + &event(json!({"type":"message_stop"}))
        }
        ProviderKind::GeminiNative => {
            let native = serde_json::from_str::<Value>(raw).unwrap_or_else(|_| json!(raw));
            event(tool_snapshot(kind, Some(native), cut))
        }
    }
}

#[tokio::test]
async fn tool_arguments_must_be_complete_objects_in_both_sse_and_json() {
    for kind in KINDS {
        for (raw, cut, valid) in [
            (r#"{"路径":7}"#, false, true),
            ("{}", false, true),
            ("{}", true, false),
            (r#"{"path":"#, false, false),
            ("[]", false, false),
        ] {
            let native = if matches!(
                kind,
                ProviderKind::OpenAiChat | ProviderKind::OpenAiResponses
            ) {
                json!(raw)
            } else {
                serde_json::from_str(raw).unwrap_or_else(|_| json!(raw))
            };
            for reply in [
                Reply::sse(tool_wire(kind, raw, cut)),
                Reply::json(200, tool_snapshot(kind, Some(native), cut)),
            ] {
                let mock = Mock::start(vec![reply]).await;
                let resp = call(&mut session(config(kind, &mock)).0).await.unwrap();
                assert_eq!(resp.status == ResponseStatus::Incomplete, cut);
                let (_, calls, _) = Provider::new(kind).digest(&resp, true);
                assert_eq!(calls.len(), 1, "{kind}");
                assert_eq!(
                    calls[0].invalid.is_none(),
                    valid,
                    "{kind}, {raw}, cut={cut}"
                );
                if valid {
                    assert_eq!(
                        serde_json::from_str::<Value>(&calls[0].arguments).unwrap(),
                        serde_json::from_str::<Value>(raw).unwrap()
                    );
                }
            }
        }
    }
}

#[tokio::test]
async fn missing_arguments_reach_the_model_as_a_paired_error_not_an_empty_tool_invocation() {
    struct Probe;
    #[async_trait::async_trait]
    impl crate::tool::KernelTool for Probe {
        fn name(&self) -> &str {
            "probe"
        }
        fn description(&self) -> String {
            "test probe".into()
        }
        fn input_schema(&self) -> Value {
            json!({"type":"object"})
        }
        fn concurrency_safe(&self, _: &Value) -> bool {
            panic!("invalid arguments reached tool scheduling")
        }
        async fn execute(
            &self,
            _: Value,
            _: &ToolCtx,
            _: crate::tool::ToolUpdateSink,
        ) -> Result<ToolOutput, crate::tool::ToolError> {
            panic!("invalid arguments reached tool execution")
        }
    }
    for kind in KINDS {
        let tmp = tempfile::tempdir().unwrap();
        let mock = Mock::start(vec![
            Reply::json(200, tool_snapshot(kind, None, false)),
            ok(kind),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.workdir = tmp.path().into();
        cfg.max_turns = Some(2);
        let (mut sess, events) = session(cfg);
        sess.tools().register(ScopeId::new(), Arc::new(Probe));
        assert_eq!(
            sess.submit_turn("use the tool", vec![]).await,
            KernelTurnOutcome::Completed("ok".into())
        );
        let b = mock.bodies();
        assert_eq!(b.len(), 2);
        assert!(
            b[1].to_string().contains("expected a complete JSON object"),
            "{kind}"
        );
        assert!(!events
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, KernelEvent::ToolStarted { .. })));
    }
}

#[tokio::test]
async fn protocol_terminators_cannot_launder_unfinished_calls() {
    let anth_start = event(
        json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t","name":"probe","input":{}}}),
    );
    let anth_delta = event(json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}));
    for (kind, broken) in [
        (
            ProviderKind::Anthropic,
            anth_start.clone() + &anth_delta + &event(json!({"type":"message_stop"})),
        ),
        (ProviderKind::Anthropic, anth_delta),
        (
            ProviderKind::GeminiNative,
            event(
                json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"probe","partialArgs":[],"willContinue":true}}]}}]}),
            ),
        ),
        (
            ProviderKind::GeminiNative,
            event(json!({"candidates":[{"finishReason":"MALFORMED_FUNCTION_CALL"}]})),
        ),
        (ProviderKind::GeminiNative, "data: [DONE]\n\n".into()),
        (
            ProviderKind::OpenAiResponses,
            event(
                json!({"type":"response.output_item.added","output_index":0,"item":{"type":"function_call"}}),
            ) + &event(
                json!({"type":"response.completed","response":{"status":"completed","output":[]}}),
            ),
        ),
        (
            ProviderKind::OpenAiChat,
            event(
                json!({"choices":[{"delta":{"tool_calls":[{"function":{"name":"probe","arguments":"{}"}}]}}]}),
            ) + "data: [DONE]\n\n",
        ),
    ] {
        let mock = Mock::start(vec![Reply::sse(broken)]).await;
        let (mut sess, events) = session(config(kind, &mock));
        assert!(call(&mut sess).await.is_err(), "{kind}");
        assert!(!events
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, KernelEvent::Stream(StreamEvent::Completed))));
    }
}

#[tokio::test]
async fn fragmented_utf8_crlf_and_unexpected_eof_recover_without_duplicate_deltas() {
    for kind in KINDS {
        let broken = text_wire(kind, "世", false) + "data: {\"partial\":";
        let mock = Mock::start(vec![
            Reply::sse(broken),
            Reply::sse(text_wire(kind, "世界", true)),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.stream_max_retries = 1;
        let (mut sess, events) = session(cfg);
        let resp = call(&mut sess).await.unwrap();
        assert_eq!(Provider::new(kind).digest(&resp, true).2, "世界");
        let events = events.0.lock().unwrap();
        let visible: String = events
            .iter()
            .filter_map(|e| match e {
                KernelEvent::Stream(StreamEvent::TextDelta(s)) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(visible, "世界", "{kind}");
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, KernelEvent::Stream(StreamEvent::Completed)))
                .count(),
            1
        );
        assert!(events
            .iter()
            .any(|e| matches!(e, KernelEvent::Retry { layer, .. } if layer == "stream")));
        assert_eq!(mock.bodies().len(), 2);
    }
}

fn visible_text(events: &[KernelEvent]) -> String {
    events
        .iter()
        .filter_map(|e| match e {
            KernelEvent::Stream(StreamEvent::TextDelta(s)) => Some(s.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn malformed_frame_is_not_spliced_and_only_the_divergent_winner_is_committed() {
    for kind in KINDS {
        let dir = tempfile::tempdir().unwrap();
        let old = "discard-this-draft";
        let new = "完整的新回复";
        let wire = text_wire(kind, old, false) + "data: {invalid\n\n" + &text_wire(kind, "", true);
        let mock = Mock::start(vec![
            Reply::sse(wire),
            Reply::sse(text_wire(kind, new, true)),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.stream_max_retries = 1;
        cfg.max_turns = Some(1);
        cfg.workdir = dir.path().into();
        let events = Arc::new(Events::default()); // Existing append-only host, no discard support.
        let mut ports = HostPorts::local_default(dir.path());
        ports.events = events.clone();
        let mut sess = KernelSession::open(dir.path(), "test", "system", cfg, ports).unwrap();
        assert_eq!(
            sess.submit_turn("finish", vec![]).await,
            KernelTurnOutcome::Completed(new.into())
        );
        drop(sess);

        let events = events.0.lock().unwrap();
        assert_eq!(visible_text(&events), new, "{kind}");
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, KernelEvent::Stream(StreamEvent::Completed)))
                .count(),
            1
        );
        assert!(
            matches!(events.last(), Some(KernelEvent::TurnCompleted { status, summary, .. }) if status == "completed" && summary == new)
        );
        let bodies = mock.bodies();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0], bodies[1]);

        let path = dir.path().join("session.jsonl");
        assert!(!std::fs::read_to_string(&path).unwrap().contains(old));
        let items = SessionTree::load(&path).unwrap().active_wire_items(kind);
        assert_eq!(items.len(), 2);
        let text = match kind {
            ProviderKind::OpenAiChat => &items[1]["content"],
            ProviderKind::OpenAiResponses | ProviderKind::Anthropic => {
                &items[1]["content"][0]["text"]
            }
            ProviderKind::GeminiNative => &items[1]["parts"][0]["text"],
        };
        assert_eq!(text, new, "{kind}");
        let meta: SessionMeta =
            serde_json::from_slice(&std::fs::read(dir.path().join(".state/meta.json")).unwrap())
                .unwrap();
        assert_eq!(meta.finish_summary.as_deref(), Some(new));
    }
}

// A live consumer with an actual draft reducer, not a log that ignores resets.
#[derive(Default)]
struct LiveEvents {
    draft: Mutex<Vec<StreamEvent>>,
    discarded: Mutex<Vec<(String, String, u64, Vec<StreamEvent>)>>,
    sealed: bool,
}

impl EventSinkPort for LiveEvents {
    fn emit(&self, event: KernelEvent) {
        match event {
            KernelEvent::ModelRoundStarted { .. } => self.draft.lock().unwrap().clear(),
            KernelEvent::Stream(ev) => self.draft.lock().unwrap().push(ev),
            _ => {}
        }
    }

    fn stream_draft_rollback(&self) -> Option<&dyn crate::ports::StreamDraftRollback> {
        Some(self)
    }
}

impl crate::ports::StreamDraftRollback for LiveEvents {
    fn discard(&self, session: &str, turn: &str, round: u64) -> bool {
        if self.sealed {
            return false;
        }
        let old = std::mem::take(&mut *self.draft.lock().unwrap());
        self.discarded
            .lock()
            .unwrap()
            .push((session.into(), turn.into(), round, old));
        true
    }
}

#[tokio::test]
async fn live_rollback_is_scoped_to_the_draft_after_a_committed_tool_round() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[derive(Default)]
    struct Probe(AtomicUsize);

    #[async_trait::async_trait]
    impl crate::tool::KernelTool for Probe {
        fn name(&self) -> &str {
            "probe"
        }
        fn description(&self) -> String {
            "Count executions".into()
        }
        fn input_schema(&self) -> Value {
            json!({"type":"object"})
        }
        async fn execute(
            &self,
            _: Value,
            _: &ToolCtx,
            _: crate::tool::ToolUpdateSink,
        ) -> Result<ToolOutput, crate::tool::ToolError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(ToolOutput::text("committed receipt"))
        }
    }

    use StreamEvent::*;
    let kind = ProviderKind::OpenAiChat;
    let reasoning = event(json!({"choices":[{"delta":{"reasoning_content":"check"}}]}));
    let abandoned_call = event(json!({"choices":[{"delta":{"tool_calls":[
        {"id":"abandoned-call","function":{"name":"probe","arguments":"{}"}}
    ]}}]}));
    let mock = Mock::start(vec![
        Reply::json(200, tool_snapshot(kind, Some(json!("{}")), false)),
        Reply::sse(reasoning.clone() + &text_wire(kind, "前缀·旧", false) + &abandoned_call),
        Reply::sse(reasoning + &text_wire(kind, "前缀", false) + &text_wire(kind, "·新", true)),
    ])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = config(kind, &mock);
    cfg.workdir = dir.path().into();
    cfg.max_turns = Some(2);
    cfg.stream_max_retries = 1;
    let live = Arc::new(LiveEvents::default());
    let mut sess = session_with_events(cfg, live.clone());
    let probe = Arc::new(Probe::default());
    sess.tools().register(ScopeId::new(), probe.clone());
    assert_eq!(
        sess.submit_turn_with_id(Some("delegate".into()), "finish", vec![])
            .await,
        KernelTurnOutcome::Completed("前缀·新".into())
    );

    assert_eq!(
        live.discarded.lock().unwrap().as_slice(),
        &[(
            "wire-session".into(),
            "delegate".into(),
            2,
            vec![
                ReasoningPartAdded,
                ReasoningDelta("check".into()),
                TextDelta("前缀·旧".into())
            ],
        )]
    );
    assert_eq!(
        *live.draft.lock().unwrap(),
        [
            ReasoningPartAdded,
            ReasoningDelta("check".into()),
            TextDelta("前缀".into()),
            TextDelta("·新".into()),
            ReasoningPartDone,
            OutputItemDone,
            Completed,
        ]
    );
    let requests = mock.bodies();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1], requests[2]);
    assert_eq!(probe.0.load(Ordering::SeqCst), 1);
    let items = sess.tree().active_wire_items(kind);
    assert_eq!(items.len(), 4);
    assert_eq!(items[2]["role"], "tool");
    assert_eq!(items[2]["content"], "committed receipt");
    assert_eq!(items[3]["content"], "前缀·新");
    assert!(!serde_json::to_string(&items)
        .unwrap()
        .contains("abandoned-call"));
}

#[tokio::test]
async fn shorter_and_snapshot_only_retries_close_the_right_live_draft_once() {
    let kind = ProviderKind::OpenAiResponses;
    for (new, reply, resets) in [
        ("短", Reply::sse(text_wire(kind, "短", true)), 1),
        ("JSON", Reply::json(200, text_json(kind, "JSON")), 1),
        (
            "快照",
            Reply::sse(event(
                json!({"type":"response.completed","response":text_json(kind, "快照")}),
            )),
            1,
        ),
        ("短句续完", Reply::sse(text_wire(kind, "短句续完", true)), 0),
    ] {
        let mock = Mock::start(vec![Reply::sse(text_wire(kind, "短句", false)), reply]).await;
        let mut cfg = config(kind, &mock);
        cfg.stream_max_retries = 1;
        let live = Arc::new(LiveEvents::default());
        let resp = call(&mut session_with_events(cfg, live.clone()))
            .await
            .unwrap();
        assert_eq!(Provider::new(kind).digest(&resp, true).2, new);
        let draft = live.draft.lock().unwrap();
        let text: String = draft
            .iter()
            .filter_map(|ev| match ev {
                StreamEvent::TextDelta(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, new);
        assert_eq!(
            draft
                .iter()
                .filter(|e| **e == StreamEvent::Completed)
                .count(),
            1
        );
        assert_eq!(draft.last(), Some(&StreamEvent::Completed));
        assert_eq!(live.discarded.lock().unwrap().len(), resets);
    }
}

#[tokio::test]
async fn replay_cannot_bypass_the_retry_limit_or_publish_a_second_conflicting_generation() {
    let kind = ProviderKind::OpenAiChat;
    for (limit, requests, reason) in [(1, 2, "ended before"), (4, 3, "diverged a second time")] {
        let mock = Mock::start(vec![
            Reply::sse(text_wire(kind, "first", false)),
            Reply::sse(text_wire(kind, "second", false)),
            Reply::sse(text_wire(kind, "third", false) + &tool_wire(kind, "{}", false)),
        ])
        .await;
        let mut cfg = config(kind, &mock);
        cfg.stream_max_retries = limit;
        let (mut sess, events) = session(cfg);
        assert!(
            matches!(sess.submit_turn("try", vec![]).await, KernelTurnOutcome::Error(s) if s.contains(reason))
        );
        assert_eq!(mock.bodies().len(), requests);
        assert_eq!(sess.tree().active_wire_items(kind).len(), 1); // only the user
        assert!(!events
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|e| matches!(e, KernelEvent::Stream(_) | KernelEvent::ToolStarted { .. })));
    }
}

#[tokio::test]
async fn a_sealed_live_draft_refuses_replacement_without_dispatching_new_calls() {
    let kind = ProviderKind::OpenAiChat;
    let mock = Mock::start(vec![
        Reply::sse(text_wire(kind, "sealed", false)),
        Reply::sse(text_wire(kind, "do not publish", false) + &tool_wire(kind, "{}", false)),
    ])
    .await;
    let mut cfg = config(kind, &mock);
    cfg.stream_max_retries = 4;
    let live = Arc::new(LiveEvents {
        sealed: true,
        ..Default::default()
    });
    let mut sess = session_with_events(cfg, live.clone());
    assert!(
        matches!(sess.submit_turn("try", vec![]).await, KernelTurnOutcome::Error(s) if s.contains("cannot retract"))
    );
    assert_eq!(
        *live.draft.lock().unwrap(),
        [StreamEvent::TextDelta("sealed".into())]
    );
    assert_eq!(sess.meta().tool_calls, 0);
    assert_eq!(sess.tree().active_wire_items(kind).len(), 1);
    assert_eq!(mock.bodies().len(), 2);
}

#[tokio::test]
async fn usage_limit_reached_and_oversized_429_do_not_stall_subsequent_sessions() {
    let kind = ProviderKind::OpenAiChat;
    let cases = [
        (
            "usage_limit_reached_with_long_retry_after",
            Reply::json(
                429,
                json!({
                    "error": {
                        "type": "usage_limit_reached",
                        "message": "The usage limit has been reached",
                        "resets_in_seconds": 219062
                    }
                }),
            )
            .header("retry-after", "219062"),
            4,
        ),
        (
            "usage_limit_reached_without_retry_after",
            Reply::json(
                429,
                json!({
                    "error": {
                        "code": "usage_limit_reached",
                        "message": "The usage limit has been reached",
                        "resets_in_seconds": 219062
                    }
                }),
            ),
            4,
        ),
        (
            "busy_with_oversized_retry_after",
            Reply::new(429, "text/plain", Body::from("busy")).header("retry-after", "219062"),
            4,
        ),
        (
            "rate_limit_with_oversized_resets_in_seconds",
            Reply::json(
                429,
                json!({
                    "error": {
                        "code": "rate_limit_exceeded",
                        "message": "too many requests",
                        "resets_in_seconds": 219062
                    }
                }),
            ),
            0,
        ),
    ];

    for (label, first_reply, max_retries) in cases {
        let mock = Mock::start(vec![first_reply, ok(kind)]).await;
        let mut cfg = config(kind, &mock);
        cfg.request_max_retries = max_retries;
        assert!(cfg.retry_budget_s.is_none(), "{label}");

        // 首个会话在默认 retry_budget_s: None 下必须快速失败，不能静默死等。
        let (mut first, first_events) = session(cfg.clone());
        let res = tokio::time::timeout(Duration::from_secs(2), call(&mut first))
            .await
            .unwrap_or_else(|_| panic!("{label}: first session stalled"));
        assert!(
            matches!(res, Err(KernelCallError::Model(e)) if e.status == 429),
            "{label}: unexpected first result"
        );
        assert!(
            !first_events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, KernelEvent::Retry { .. })),
            "{label}: should not emit bogus Retry event"
        );

        // 全新会话请求同一路由必须立即打到网关（模拟多号池切号成功），绝不被冷却表锁死。
        let (mut second, second_events) = session(cfg);
        tokio::time::timeout(Duration::from_secs(2), call(&mut second))
            .await
            .unwrap_or_else(|_| panic!("{label}: second session stalled"))
            .unwrap_or_else(|_| panic!("{label}: second session failed"));
        assert!(
            !second_events
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|e| matches!(e, KernelEvent::Retry { layer, .. } if layer == "cooldown")),
            "{label}: second session unexpectedly waited on cooldown"
        );
        assert_eq!(mock.bodies().len(), 2, "{label}");
    }
}

#[tokio::test]
async fn shared_cooldown_wait_emits_cooldown_retry_event_for_new_session() {
    let kind = ProviderKind::OpenAiChat;
    let mock = Mock::start(vec![
        Reply::new(429, "text/plain", Body::from("busy")).header("retry-after", "0.25"),
        ok(kind),
    ])
    .await;
    let cfg = config(kind, &mock);
    assert!(cfg.retry_budget_s.is_none());

    let (mut first, _) = session(cfg.clone());
    assert!(matches!(
        call(&mut first).await,
        Err(KernelCallError::Model(e)) if e.status == 429
    ));

    let started = tokio::time::Instant::now();
    let (mut second, second_events) = session(cfg);
    tokio::time::timeout(Duration::from_secs(3), call(&mut second))
        .await
        .expect("short cooldown should finish quickly")
        .expect("second session should succeed after cooldown");
    assert!(started.elapsed() >= Duration::from_millis(200));

    let events = second_events.0.lock().unwrap();
    assert!(
        events.iter().any(|e| matches!(
            e,
            KernelEvent::Retry {
                status: Some(429),
                layer,
                wait_s,
                ..
            } if layer == "cooldown" && *wait_s >= 0.2
        )),
        "expected cooldown KernelEvent::Retry, got {events:?}"
    );
    assert_eq!(mock.bodies().len(), 2);
}
