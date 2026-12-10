//! A gateway may forget a thread while the kernel still has its complete local transcript.
//! Check what actually crosses HTTP, not the provider's continuation bookkeeping.
use std::sync::{Arc, Mutex};

use axum::http::{HeaderMap, StatusCode};
use axum::{routing::post, Json, Router};
use flint_kernel::providers::{
    NormalizedResponse, OutgoingRequestInfo, Provider, ProviderError, SendContext,
};
use flint_kernel::ProviderKind::{Anthropic, GeminiNative, OpenAiChat, OpenAiResponses};
use flint_kernel::{HostPorts, KernelConfig, KernelSession, KernelTurnOutcome, ProviderKind};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

const UNKNOWN_THREAD: &str = "ASB ThreadService/Attach failed: unknown thread";
const SESSION: &str = "11111111-2222-4333-8444-555555555555";
const PROMPT: &str = "Answer the follow-up using the earlier exchange.";
const THREAD_HEADER: &str = "X-ThReAd-Id";

type Reply = (StatusCode, Value);

struct Request {
    headers: HeaderMap,
    body: Value,
}

struct Gateway {
    url: String,
    requests: Arc<Mutex<Vec<Request>>>,
    server: tokio::task::JoinHandle<()>,
}

impl Gateway {
    async fn start(replies: Vec<Reply>) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let seen = Arc::clone(&requests);
        let replies = Arc::new(Mutex::new(replies.into_iter()));
        let app =
            Router::new().fallback(post(move |headers: HeaderMap, Json(body): Json<Value>| {
                seen.lock().unwrap().push(Request { headers, body });
                let (status, reply) = replies.lock().unwrap().next().unwrap_or_else(|| {
                    (
                        StatusCode::IM_A_TEAPOT,
                        json!({"error":"unexpected request"}),
                    )
                });
                async move { (status, Json(reply)) }
            }));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            url,
            requests,
            server,
        }
    }

    fn config(&self, kind: ProviderKind) -> KernelConfig {
        KernelConfig {
            provider: kind,
            api_base: self.url.clone(),
            api_key: Some("loopback-only".into()), // Never resolve a developer's environment key.
            stream: false,
            max_output_tokens: Some(256),
            request_max_retries: 0,
            stream_max_retries: 0,
            custom_headers: [("X-Route-Label".into(), "keep-me".into())].into(),
            ..Default::default()
        }
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.server.abort();
    }
}

fn bad(message: &str) -> Reply {
    (
        StatusCode::BAD_REQUEST,
        json!({"error":{"type":"invalid_request_error","message":message}}),
    )
}

fn user(kind: ProviderKind, text: &str) -> Value {
    Provider::new(kind).user_message(&[json!({"type":"input_text","text":text})])
}

fn assistant(kind: ProviderKind, text: &str) -> Value {
    match kind {
        OpenAiResponses => {
            json!({"type":"message","role":"assistant","content":[{"type":"output_text","text":text}]})
        }
        OpenAiChat => json!({"role":"assistant","content":text}),
        Anthropic => json!({"role":"assistant","content":[{"type":"text","text":text}]}),
        GeminiNative => json!({"role":"model","parts":[{"text":text}]}),
    }
}

fn ok(kind: ProviderKind, text: &str) -> Reply {
    let message = assistant(kind, text);
    let body = match kind {
        OpenAiResponses => {
            json!({"id":format!("resp_{text}"),"status":"completed","output":[message]})
        }
        OpenAiChat => json!({"choices":[{"message":message,"finish_reason":"stop"}]}),
        Anthropic => json!({"content":message["content"],"stop_reason":"end_turn"}),
        GeminiNative => json!({"candidates":[{"content":message,"finishReason":"STOP"}]}),
    };
    (StatusCode::OK, body)
}

async fn send(
    cfg: &KernelConfig,
    items: &[Value],
    cancel: CancellationToken,
    before_send: &mut (dyn FnMut(&OutgoingRequestInfo<'_>) + Send),
) -> Result<NormalizedResponse, ProviderError> {
    let mut ctx = SendContext {
        cfg,
        prompt: PROMPT,
        items,
        tools: &[json!({"type":"function","name":"lookup","parameters":{"type":"object"}})],
        session_id: SESSION,
        api_key: cfg.api_key.as_deref(),
        request_ends: &mut Vec::new(),
        no_stream_options: &mut false,
        unsupported_reasoning_fields: &mut Default::default(),
        cancel,
        before_send,
        on_stream: &mut |_| {},
    };
    // Desktop/daemon execute these calls on multithreaded runtimes.
    fn sendable<F: Send>(f: F) -> F {
        f
    }
    sendable(Provider::new(cfg.provider).send(&mut ctx)).await
}

#[tokio::test]
async fn unknown_thread_replays_native_history_instead_of_the_configured_delta() {
    for (kind, header, key) in [
        (OpenAiResponses, "session_id", "input"),
        (OpenAiResponses, THREAD_HEADER, "input"),
        (OpenAiChat, THREAD_HEADER, "messages"),
        (Anthropic, THREAD_HEADER, "messages"),
        (GeminiNative, THREAD_HEADER, "contents"),
    ] {
        let gateway = Gateway::start(vec![bad(UNKNOWN_THREAD), ok(kind, "recovered")]).await;
        let mut cfg = gateway.config(kind);
        let id = if header == THREAD_HEADER {
            cfg.prompt_cache_key = false; // The explicit gateway header is the only identifier.
            cfg.custom_headers
                .insert(header.into(), "thread-old".into());
            "thread-old"
        } else {
            SESSION // No custom affinity: Responses supplies both defaults.
        };

        let items = vec![
            user(kind, "earlier question"),
            assistant(kind, "earlier answer"),
            user(kind, "follow-up"),
        ];
        let original = items.clone();
        let delta = json!([items[2]]);
        cfg.request_extra = json!({(key):delta, "gateway_options":{"detail":"brief"}})
            .as_object()
            .cloned();

        let response = send(&cfg, &items, CancellationToken::new(), &mut |_| {})
            .await
            .unwrap_or_else(|err| panic!("{kind:?} ({header}): {err}"));
        assert_eq!(Provider::new(kind).digest(&response, false).2, "recovered");
        assert_eq!(items, original);

        let requests = gateway.requests.lock().unwrap();
        assert_eq!(requests.len(), 2, "{kind:?} ({header})");
        let (first, replay) = (&requests[0], &requests[1]);
        assert_eq!(first.headers[header], id);
        assert!(!replay.headers.contains_key(header));
        if header == "session_id" {
            assert_eq!(first.body["prompt_cache_key"], SESSION);
        }
        assert_eq!(first.body[key], delta);
        for request in [first, replay] {
            assert_eq!(request.headers["x-route-label"], "keep-me");
        }
        assert_eq!(first.body["gateway_options"], json!({"detail":"brief"}));
        assert!(!first.body["tools"].as_array().unwrap().is_empty());

        let mut full = original;
        if kind == OpenAiChat {
            full.insert(0, json!({"role":"system","content":PROMPT}));
        }
        let mut expected = first.body.clone();
        expected.as_object_mut().unwrap().remove("prompt_cache_key");
        expected[key] = json!(full);
        assert_eq!(replay.body, expected, "{kind:?} ({header})");
    }
}

#[tokio::test]
async fn explicit_body_handles_and_error_codes_without_affinity() {
    for (key, value, error) in [
        (
            "thread_id",
            json!("thread_old"),
            json!({"message": UNKNOWN_THREAD}),
        ),
        (
            "previous_response_id",
            json!("resp_old"),
            json!({"code":"previous_response_not_found"}),
        ),
        (
            "conversation",
            json!({"id":"conv_old"}),
            json!({"message":"conversation not found"}),
        ),
    ] {
        let gateway = Gateway::start(vec![
            (StatusCode::BAD_REQUEST, json!({"error": error})),
            ok(OpenAiResponses, "recovered"),
        ])
        .await;
        let mut cfg = gateway.config(OpenAiResponses);
        cfg.prompt_cache_key = false;
        cfg.request_extra = json!({(key):value}).as_object().cloned();
        let history = [
            user(OpenAiResponses, "local context"),
            json!({"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{}"}),
            json!({"type":"function_call_output","call_id":"call_1","output":"earlier tool result"}),
            user(OpenAiResponses, "continue"),
        ];
        send(&cfg, &history, CancellationToken::new(), &mut |_| {})
            .await
            .unwrap();
        let requests = gateway.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].body[key], value);
        assert!(requests[1].body.get(key).is_none());
        assert_eq!(requests[1].body["input"], json!(history));
    }
}

fn session(cfg: KernelConfig, id: &str) -> KernelSession {
    let ports = HostPorts::local_default(cfg.workdir.clone());
    KernelSession::open_ephemeral(id, "test", PROMPT, cfg, ports, vec![]).unwrap()
}

async fn turn(session: &mut KernelSession, text: &str, expected: &str) {
    let outcome = session.submit_turn(text, vec![]).await;
    assert!(
        matches!(&outcome, KernelTurnOutcome::Completed(reply) if reply == expected),
        "{outcome:?}"
    );
}

#[tokio::test]
async fn rejected_previous_response_id_stays_detached_only_for_its_session_and_value() {
    let kind = OpenAiResponses;
    let gateway = Gateway::start(vec![
        ok(kind, "seed"),
        bad("previous_response_id not found"),
        ok(kind, "recovered"),
        ok(kind, "next"),
        ok(kind, "changed"),
        ok(kind, "fresh"),
    ])
    .await;
    let dir = tempfile::tempdir().unwrap();
    let mut cfg = gateway.config(kind);
    cfg.workdir = dir.path().to_owned();
    cfg.prompt_cache_key = false; // previous_response_id alone must be sufficient.
    let mut active = session(cfg.clone(), SESSION);
    turn(&mut active, "first", "seed").await;

    let delta = json!([user(kind, "second")]);
    cfg.request_extra = json!({"previous_response_id":"resp_seed","input":delta})
        .as_object()
        .cloned();
    active.config_mut().request_extra = cfg.request_extra.clone();
    turn(&mut active, "second", "recovered").await;
    turn(&mut active, "third", "next").await;

    let local = vec![
        user(kind, "first"),
        assistant(kind, "seed"),
        user(kind, "second"),
        assistant(kind, "recovered"),
        user(kind, "third"),
        assistant(kind, "next"),
    ];
    assert_eq!(active.tree().active_wire_items(kind), local);

    active
        .config_mut()
        .request_extra
        .as_mut()
        .unwrap()
        .insert("previous_response_id".into(), json!("resp_next"));
    turn(&mut active, "fourth", "changed").await;
    turn(&mut session(cfg, "fresh-session"), "independent", "fresh").await;

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 6);
    assert_eq!(requests[1].body["previous_response_id"], "resp_seed");
    assert_eq!(requests[1].body["input"], delta);
    assert!(requests[2].body.get("previous_response_id").is_none());
    assert_eq!(requests[2].body["input"], json!(&local[..3]));
    assert!(requests[3].body.get("previous_response_id").is_none());
    assert_eq!(requests[3].body["input"], json!(&local[..5]));
    assert_eq!(requests[4].body["previous_response_id"], "resp_next");
    assert_eq!(requests[5].body["previous_response_id"], "resp_seed");
}

#[tokio::test]
async fn only_an_identified_stale_request_can_retry_and_a_second_400_is_final() {
    for (affinity, errors) in [
        (true, vec!["unknown model"]),
        (true, vec!["Invalid conversation: tool role has no call ID"]),
        (true, vec!["previous_response_id not found"]), // Affinity, but no previous_response_id.
        (false, vec![UNKNOWN_THREAD]),
        (true, vec![UNKNOWN_THREAD, "ASB: unknown thread on replay"]),
    ] {
        let gateway = Gateway::start(errors.iter().map(|s| bad(s)).collect()).await;
        let mut cfg = gateway.config(OpenAiResponses);
        cfg.prompt_cache_key = affinity;
        let items = [user(OpenAiResponses, "question")];
        let err = send(&cfg, &items, CancellationToken::new(), &mut |_| {})
            .await
            .unwrap_err();
        let ProviderError::HttpStatus {
            status: 400, body, ..
        } = err
        else {
            panic!("expected the final HTTP 400, got {err:?}");
        };
        assert!(body.contains(*errors.last().unwrap()), "{body}");
        let requests = gateway.requests.lock().unwrap();
        assert_eq!(requests.len(), errors.len());
        assert_eq!(requests[0].headers.contains_key("session_id"), affinity);
        assert_eq!(requests[0].body.get("prompt_cache_key").is_some(), affinity);
    }
}

#[tokio::test]
async fn cancellation_at_the_replay_boundary_prevents_the_second_http_request() {
    let gateway = Gateway::start(vec![bad(UNKNOWN_THREAD)]).await;
    let cfg = gateway.config(OpenAiResponses);
    let cancel = CancellationToken::new();
    let mut attempts = 0;
    let result = send(
        &cfg,
        &[user(OpenAiResponses, "question")],
        cancel.clone(),
        &mut |_| {
            attempts += 1;
            if attempts == 2 {
                cancel.cancel();
            }
        },
    )
    .await;
    assert!(
        matches!(result, Err(ProviderError::Cancelled)),
        "{result:?}"
    );
    assert_eq!(gateway.requests.lock().unwrap().len(), 1);
}
