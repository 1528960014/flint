//! Negotiate the public preview port and observe the first token while the
//! gateway is still holding the first SSE connection open.
use axum::{
    body::{Body, Bytes},
    http::Response,
    routing::post,
    Router,
};
use flint_kernel::{
    engine::{StreamPreviewEvent, StreamPreviewId, StreamPreviewSink},
    providers::StreamEvent,
    EventSinkPort, HostPorts, KernelConfig, KernelEvent, KernelSession, KernelTurnOutcome,
    ProviderKind,
};
use futures_util::{stream, StreamExt};
use serde_json::json;
use std::{
    convert::Infallible,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::sync::Notify;

#[derive(Default)]
struct Observer {
    first_token: Notify,
    previews: Mutex<Vec<(uuid::Uuid, u64, u64, String)>>,
    committed: Mutex<Vec<String>>,
}

impl StreamPreviewSink for Observer {
    fn preview(&self, id: StreamPreviewId<'_>, event: StreamPreviewEvent<'_>) -> bool {
        assert_eq!(
            (id.session_id, id.turn_id, id.round_index),
            ("session", "turn", 1)
        );
        let frame = match event {
            StreamPreviewEvent::Begin => "begin",
            StreamPreviewEvent::Accepted => "accept",
            StreamPreviewEvent::Discard => "discard",
            StreamPreviewEvent::TextDelta(s) => s,
            _ => return true,
        };
        self.previews
            .lock()
            .unwrap()
            .push((id.call_id, id.attempt, id.generation, frame.into()));
        if frame == "draft one" {
            self.first_token.notify_one()
        }
        true
    }
}

impl EventSinkPort for Observer {
    fn emit(&self, event: KernelEvent) {
        match event {
            KernelEvent::Stream(StreamEvent::TextDelta(s)) => {
                self.committed.lock().unwrap().push(s)
            }
            KernelEvent::Stream(StreamEvent::Completed) => {
                self.committed.lock().unwrap().push("end".into())
            }
            KernelEvent::ToolStarted { .. } => panic!("preview may never dispatch a tool"),
            _ => {}
        }
    }
}

#[tokio::test]
async fn first_token_precedes_eof_and_two_divergent_retries_commit_only_the_winner() {
    let release = Arc::new(Notify::new());
    let unblock = release.clone();
    let sends = Arc::new(AtomicUsize::new(0));
    let count = sends.clone();
    let app = Router::new().fallback(post(move || {
        let n = count.fetch_add(1, Ordering::SeqCst);
        let unblock = unblock.clone();
        async move {
            let msg = ["draft one", "different draft", "winner"][n];
            let chunk = format!("data: {}\n\n", json!({"choices":[{"index":0,"delta":{"content":msg}}]}));
            let initial = stream::once(async move { Ok::<Bytes, Infallible>(Bytes::from(chunk)) });
            let end = stream::once(async move {
                if n == 0 { unblock.notified().await; }
                Ok::<Bytes, Infallible>(if n == 2 {
                    Bytes::from_static(b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
                } else { Bytes::new() })
            });
            Response::builder().header("Content-Type","text/event-stream")
                .body(Body::from_stream(initial.chain(end))).unwrap()
        }
    }));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let cfg = KernelConfig {
        provider: ProviderKind::OpenAiChat,
        request_url: Some(url),
        stream: true,
        api_key: Some("test".into()),
        request_max_retries: 0,
        stream_max_retries: 2,
        ..Default::default()
    };
    let sink = Arc::new(Observer::default());
    let mut ports = HostPorts::local_default(".");
    ports.events = sink.clone();
    let mut session =
        KernelSession::open_ephemeral("session", "test", "", cfg, ports, vec![]).unwrap();
    session.set_stream_preview_sink(Some(sink.clone()));
    let run = async {
        session
            .submit_turn_with_id(Some("turn".into()), "finish", vec![])
            .await
    };
    let see_draft = async {
        sink.first_token.notified().await;
        assert_eq!(sends.load(Ordering::SeqCst), 1);
        assert!(sink.committed.lock().unwrap().is_empty());
        release.notify_one();
    };
    let (outcome, ()) = tokio::time::timeout(Duration::from_secs(10), async {
        tokio::join!(run, see_draft)
    })
    .await
    .unwrap();
    assert_eq!(outcome, KernelTurnOutcome::Completed("winner".into()));
    let frames = sink.previews.lock().unwrap();
    let call = frames[0].0;
    assert!(frames.iter().all(|(id, ..)| *id == call));
    assert_eq!(
        frames
            .iter()
            .map(|(_, a, g, f)| (*a, *g, f.as_str()))
            .collect::<Vec<_>>(),
        [
            (1, 1, "begin"),
            (1, 1, "draft one"),
            (1, 1, "discard"),
            (2, 2, "begin"),
            (2, 2, "different draft"),
            (2, 2, "discard"),
            (3, 3, "begin"),
            (3, 3, "winner"),
            (3, 3, "accept"),
        ]
    );
    assert_eq!(*sink.committed.lock().unwrap(), ["winner", "end"]);
    let wire = session.tree().active_wire_items(ProviderKind::OpenAiChat);
    assert_eq!(wire.len(), 2);
    assert_eq!(wire[1]["content"], "winner");
}
