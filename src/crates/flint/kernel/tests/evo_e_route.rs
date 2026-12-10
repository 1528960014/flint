//! Exercise the shared 429 gate via independent sessions, not just its registry.
use axum::{
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
    Json, Router,
};
use flint_kernel::{HostPorts, KernelConfig, KernelSession, KernelTurnOutcome, ProviderKind};
use serde_json::json;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

async fn gateway(retry_after: &'static str) -> (String, Arc<Mutex<Vec<Instant>>>) {
    let arrivals = Arc::new(Mutex::new(Vec::new()));
    let seen = arrivals.clone();
    let app = Router::new().fallback(post(move || {
        let seen = seen.clone();
        async move {
            let mut arrivals = seen.lock().unwrap();
            arrivals.push(Instant::now());
            if arrivals.len() == 1 {
                let mut headers = HeaderMap::new();
                headers.insert("retry-after", retry_after.parse().unwrap());
                (StatusCode::TOO_MANY_REQUESTS, headers, "busy").into_response()
            } else {
                Json(
                    json!({"id":"accepted","choices":[{"index":0,"finish_reason":"stop",
                    "message":{"role":"assistant","content":"ok"}}]}),
                )
                .into_response()
            }
        }
    }));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, arrivals)
}

fn worker(url: &str, id: &str, account: &str, budget: f64) -> KernelSession {
    let mut cfg = KernelConfig {
        provider: ProviderKind::OpenAiChat,
        model: "test-model".into(),
        request_url: Some(url.to_owned()),
        stream: false,
        api_key: Some("test-key".into()),
        request_max_retries: 0,
        stream_max_retries: 0,
        retry_budget_s: Some(budget),
        ..Default::default()
    };
    cfg.usage_labels.provider_instance_id = Some(account.to_owned());
    KernelSession::open_ephemeral(id, "test", "", cfg, HostPorts::local_default("."), vec![])
        .unwrap()
}

#[tokio::test]
async fn terminal_429_blocks_new_sibling_but_not_another_route_or_account() {
    let (base, arrivals) = gateway("60").await;
    let url = format!("{base}/road/a");
    let call = |mut session: KernelSession| async move { session.submit_turn("hi", vec![]).await };
    let denied = call(worker(&url, "first", "acc-one", 0.0)).await;
    assert!(
        matches!(denied, KernelTurnOutcome::Error(ref e) if e.contains("429")),
        "{denied:?}"
    );
    let denied = tokio::time::timeout(
        Duration::from_secs(2),
        call(worker(&url, "sibling", "acc-one", 0.0)),
    )
    .await
    .unwrap();
    assert!(
        matches!(denied, KernelTurnOutcome::Error(ref e) if e.contains("429")),
        "{denied:?}"
    );
    assert_eq!(
        arrivals.lock().unwrap().len(),
        1,
        "no shorten-to-budget or first-attempt bypass"
    );
    for independent in [
        worker(&url, "sibling", "acc-two", 0.0),
        worker(&format!("{base}/road/b"), "sibling", "acc-one", 0.0),
    ] {
        assert_eq!(
            call(independent).await,
            KernelTurnOutcome::Completed("ok".into())
        );
    }
    assert_eq!(arrivals.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn even_first_attempts_of_new_workers_wait_at_least_the_retry_after_floor() {
    let (url, arrivals) = gateway("0.25").await;
    assert!(matches!(
        worker(&url, "first", "shared", 2.0)
            .submit_turn("hi", vec![])
            .await,
        KernelTurnOutcome::Error(_)
    ));
    let mut tasks = tokio::task::JoinSet::new();
    for n in 0..8 {
        let mut session = worker(&url, &format!("worker-{n}"), "shared", 5.0);
        tasks.spawn(async move { session.submit_turn("hi", vec![]).await });
    }
    while let Some(result) = tasks.join_next().await {
        assert_eq!(result.unwrap(), KernelTurnOutcome::Completed("ok".into()));
    }
    let arrivals = arrivals.lock().unwrap();
    assert_eq!(arrivals.len(), 9);
    assert!(arrivals[1..]
        .iter()
        .all(|t| t.duration_since(arrivals[0]) >= Duration::from_millis(250)));
}
