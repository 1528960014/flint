//! Offline daemon admission + real ConfigStore/provider + real Markdown/cursor.
use super::*;
use crate::{
    register_all_commands_with_roots, sessions::SessionStore, system::AccountIdentityStore,
};
use axum::{routing::post, Json, Router};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

const ASSISTANT: &str = "local_fixture_persona";
const FACT_A: &str = "The user prefers diagrams with explicit units on both axes.";
const FACT_B: &str = "Use numbered headings in published release notes.";
const FACT_P: &str = "The build fixture stores its artifacts in a separate directory.";

struct Fixture {
    base: PathBuf,
    roots: FlintStorageRoots,
    config: Arc<ConfigStore>,
    catalog: Arc<WorkspaceStore>,
    persona: PathBuf,
    project: PathBuf,
    remote: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!("flint-memory-host-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&base).unwrap();
        let base = dunce::canonicalize(base).unwrap();
        let roots = FlintStorageRoots::from_test_root(base.clone());
        let persona = roots.personal_assistant_dir().join("workspace");
        let project = base.join("closed-project");
        // A registered remote may have the same spelling as an existing local directory.
        let remote = base.join("remote-spelling");
        for root in [&persona, &project, &remote] {
            fs::create_dir_all(root).unwrap();
        }
        let row = |id, kind, path: &Path| {
            json!({
                "id":id, "name":id, "workspaceKind":kind, "rootPath":path,
                "openedAt":"2025-01-01", "lastAccessed":"2025-01-01",
            })
        };
        let mut assistant = row(ASSISTANT, "assistant", &persona);
        assistant["assistantId"] = json!("persona-fixture");
        write(
            &roots.workspace_data_file(),
            json!({"workspaces":{
                (ASSISTANT):assistant, "closed":row("closed","normal",&project),
                "remote":row("remote","remote",&remote)
            }}),
        );
        let catalog = Arc::new(WorkspaceStore::with_roots(roots.clone()));
        let config = Arc::new(ConfigStore::new(base.join("config/app.json")));
        Self {
            base,
            roots,
            config,
            catalog,
            persona,
            project,
            remote,
        }
    }

    fn router(&self) -> DaemonRouter {
        let mut router = DaemonRouter::new();
        register_all_commands_with_roots(
            &mut router,
            "fixture",
            self.roots.clone(),
            self.config.clone(),
            self.catalog.clone(),
            Arc::new(SessionStore::with_roots(
                self.roots.clone(),
                Some(self.catalog.clone()),
            )),
            Arc::new(AccountIdentityStore::new(self.base.join("account.json"))),
        );
        router
    }

    fn state_path(&self) -> PathBuf {
        self.roots
            .memory_home_dir()
            .join(".index/auto-digest-state.json")
    }
    fn state(&self) -> Value {
        serde_json::from_slice(&fs::read(self.state_path()).unwrap()).unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

fn write(path: &Path, value: Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, serde_json::to_vec(&value).unwrap()).unwrap();
}

fn session(bucket: &Path, id: &str, last_ms: u64, marker: &str) {
    let dir = bucket.join(id);
    write(
        &dir.join("metadata.json"),
        json!({"sessionId":id,"lastActiveAt":last_ms,"lastTurn":{"status":"completed"}}),
    );
    write(
        &dir.join("turns/turn-0000.json"),
        json!({"turnIndex":0,"status":"completed",
        "userMessage":{"content":marker},"modelRounds":[{"textItems":[{"content":"Confirmed for the fixture."}]}]}),
    );
}

async fn mock_provider(calls: Arc<Mutex<Vec<Value>>>) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new().route("/v1/chat/completions", post(move |Json(body): Json<Value>| {
        let calls = calls.clone();
        async move {
            let input = body["messages"].to_string();
            let fact = if input.contains("diagram-marker") { FACT_A }
                else if input.contains("publish-marker") { FACT_B }
                else if input.contains("artifact-marker") { FACT_P }
                else { "An excluded transcript reached the provider unexpectedly." };
            calls.lock().unwrap().push(body);
            let payload = json!({"memories":[{"text":fact}]});
            let frame = json!({"id":"test","choices":[{"index":0,"delta":{"content":payload.to_string()},"finish_reason":null}]});
            let end = json!({"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]});
            ([("content-type","text/event-stream")],format!("data: {frame}\n\ndata: {end}\n\ndata: [DONE]\n\n"))
        }
    }));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    (
        base_url,
        tokio::spawn(async { axum::serve(listener, app).await.unwrap() }),
    )
}

async fn rpc(router: &DaemonRouter, name: &str, req: Value, events: &DaemonEventBus) -> Value {
    let response = router
        .dispatch(name, json!({"request":req}), events.clone())
        .await;
    assert!(response.error.is_none(), "{:?}", response.error);
    response.result.unwrap()
}

#[tokio::test]
async fn production_tick_catches_up_both_layouts_and_reopens_the_real_assistant_memory() {
    let f = Fixture::new();
    let now = SystemTime::now();
    let ms = now.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
    let hour = 3_600_000;
    let current = f.roots.local_workspace_sessions_dir(&f.persona);
    session(&current, "history-a", ms - 6 * 24 * hour, "diagram-marker");
    session(
        &f.roots.legacy_local_workspace_sessions_dir(&f.persona),
        "history-b",
        ms - 5 * hour,
        "publish-marker",
    );
    session(
        &f.roots.local_workspace_sessions_dir(&f.project),
        "history-p",
        ms - hour,
        "artifact-marker",
    );
    session(&current, "sub_fixture", ms - hour, "never-child");
    session(&current, "expired", ms - 8 * 24 * hour, "never-expired");
    session(
        &f.roots.local_workspace_sessions_dir(&f.remote),
        "remote-sid",
        ms - hour,
        "never-remote",
    );
    let events = DaemonEventBus::new(64);
    let calls = Arc::new(Mutex::new(vec![]));
    let (url, server) = mock_provider(calls.clone()).await;
    let model = |id| json!({"id":id,"provider":"openai","model_name":id,"base_url":url,"api_key":"fixture"});
    f.config
        .set_path(
            "ai",
            json!({"models":[model("main"),model("small")],
        "default_models":{"primary":"main","fast":"small"}}),
            &events,
        )
        .await
        .unwrap();

    // The real registered startup callback, without waiting 75s or using an
    // external provider. A duplicated startup callback must not spawn two loops.
    let mut supervisor = DaemonRouter::new();
    register(
        &mut supervisor,
        f.roots.clone(),
        f.config.clone(),
        f.catalog.clone(),
    );
    let mut rx = events.subscribe();
    supervisor.run_startup_hooks(events.clone());
    supervisor.run_startup_hooks(events.clone());
    let change = tokio::time::timeout(Duration::from_secs(15), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(change.event, UPDATED);
    assert_eq!(change.payload["operation"], "auto-digest");
    assert_eq!(change.payload["written"], 2);
    supervisor.run_shutdown_hooks(events.clone()).await;
    drop(supervisor);
    assert_eq!(calls.lock().unwrap().len(), 2);

    // A restarted daemon loads the persisted inclusive cursor and a changed
    // model config; the third eligible session isn't dropped by the per-tick cap.
    f.config
        .set_path("ai.default_models", json!({"primary":"main"}), &events)
        .await
        .unwrap();
    let stop = CancellationToken::new();
    let model = ConfiguredDigestModel {
        catalog: DaemonModelCatalog::new(f.config.clone()),
        stop: stop.clone(),
    };
    let empty = f.roots.memory_home_dir().join("sessions/old-empty");
    fs::create_dir_all(empty.join("topics")).unwrap();
    let later = now + Duration::from_secs(12 * 60);
    sweep(&f.roots, &f.catalog, &model, &events, later, true, &stop)
        .await
        .unwrap();
    let state = f.state();
    for id in ["history-a", "history-b", "history-p"] {
        assert_eq!(state["sessions"][id]["lastDigestedTurnIndex"], 0);
    }
    for id in ["sub_fixture", "expired", "remote-sid"] {
        assert!(state["sessions"].get(id).is_none());
    }
    assert!(!empty.exists());
    let initial_consolidation = state["lastConsolidationAtMs"].as_u64().unwrap();
    sweep(
        &f.roots,
        &f.catalog,
        &model,
        &events,
        later + SWEEP_INTERVAL,
        false,
        &stop,
    )
    .await
    .unwrap();
    assert_eq!(f.state()["lastConsolidationAtMs"], initial_consolidation);
    sweep(
        &f.roots,
        &f.catalog,
        &model,
        &events,
        later + CLEANUP_INTERVAL,
        true,
        &stop,
    )
    .await
    .unwrap();
    assert!(
        f.state()["lastConsolidationAtMs"].as_u64().unwrap() >= initial_consolidation + 6 * hour
    );
    {
        let calls = calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(
            calls
                .iter()
                .map(|body| body["model"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["small", "small", "main"]
        );
        assert!(calls
            .iter()
            .all(|body| !body["messages"].to_string().contains("never-")
                && body
                    .get("tools")
                    .is_none_or(|t| t.as_array().is_some_and(Vec::is_empty))));
    }
    server.abort();

    let rpc_router = f.router();
    for req in [
        json!({"assistantId":ASSISTANT,"remoteConnectionId":"ssh-fixture"}),
        json!({"assistantId":ASSISTANT,"remoteSshHost":"fixture"}),
        json!({"assistantId":ASSISTANT,"workspaceId":"remote-ws-offline"}),
        json!({"assistantId":ASSISTANT,"workspaceId":"closed","workspacePath":f.remote}),
    ] {
        let remote = rpc_router
            .dispatch(
                "memory_workbench_list",
                json!({"request":req}),
                events.clone(),
            )
            .await;
        assert!(remote.error.is_some());
    }
    for req in [
        json!({"assistantId":ASSISTANT}),
        json!({"assistantId":"persona-fixture","workspacePath":f.project,
        "assistantRoot":f.base.join("stale-client-root")}),
    ] {
        let cross_project = req.get("workspacePath").is_some();
        let list = rpc(&rpc_router, "memory_workbench_list", req, &events).await;
        let entries = list["entries"].as_array().unwrap();
        assert_eq!(
            entries
                .iter()
                .any(|e| e["scope"] == "project" && e["text"] == FACT_P),
            cross_project
        );
        for fact in [FACT_A, FACT_B] {
            assert!(entries
                .iter()
                .any(|e| e["scope"] == "assistant" && e["text"] == fact));
        }
    }
    let list = rpc(
        &rpc_router,
        "memory_workbench_list",
        json!({"workspaceId":"closed"}),
        &events,
    )
    .await;
    assert!(list["entries"]
        .as_array()
        .unwrap()
        .iter()
        .any(|e| e["scope"] == "project" && e["text"] == FACT_P));
    assert!(!f.base.join("stale-client-root").exists());
    assert!(!f
        .roots
        .personal_assistant_dir()
        .join(format!("workspace-{ASSISTANT}"))
        .exists());
}

#[tokio::test]
async fn ambiguous_legacy_slug_is_not_assigned_to_either_project() {
    let f = Fixture::new();
    let other = f.base.join("closed_project");
    fs::create_dir(&other).unwrap();
    f.catalog.open_path(other.to_str().unwrap()).await.unwrap();
    let views = workspace_views(&f.roots, &f.catalog).await.unwrap();
    let ambiguous = f.roots.legacy_local_workspace_sessions_dir(&f.project);
    assert_eq!(
        ambiguous,
        f.roots.legacy_local_workspace_sessions_dir(&other)
    );
    assert!(!views.iter().any(|v| v.sessions_dir == ambiguous));
    for path in [&f.project, &other] {
        assert!(views.iter().any(
            |v| v.sessions_dir == f.roots.local_workspace_sessions_dir(path)
                && v.roots.project_workspace.as_ref() == Some(path)
        ));
    }
    // Only the registered directory disappears, not its history in product home.
    fs::rename(&other, f.base.join("offline-drive")).unwrap();
    let views = workspace_views(&f.roots, &f.catalog).await.unwrap();
    assert!(!views.iter().any(|v| v.sessions_dir == ambiguous));
    assert!(!other.exists());
}

#[tokio::test]
async fn explicit_roots_registration_never_starts_or_retains_memory_maintenance() {
    let f = Fixture::new();
    let events = DaemonEventBus::new(32);
    let baseline = Arc::strong_count(&f.catalog);
    let router = f.router();
    let registered = Arc::strong_count(&f.catalog);
    router.run_startup_hooks(events.clone());
    assert_eq!(
        Arc::strong_count(&f.catalog),
        registered,
        "a background catalog owner escaped startup"
    );
    router.run_shutdown_hooks(events).await;
    drop(router);
    assert_eq!(Arc::strong_count(&f.catalog), baseline);
    assert!(!f.state_path().exists());
    assert!(!f
        .roots
        .memory_home_dir()
        .join(".index/auto-digest.lock")
        .exists());
}

#[tokio::test]
async fn sweep_immediately_backfills_embeddings_for_freshly_digested_memories_without_consolidation() {
    let f = Fixture::new();
    let now = SystemTime::now();
    let ms = now.duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
    let hour = 3_600_000;
    let current = f.roots.local_workspace_sessions_dir(&f.persona);
    session(&current, "digest-embed-a", ms - hour, "diagram-marker");

    // Seed lastConsolidationAtMs to `now` so the six-hour consolidation clock is NOT due.
    write(
        &f.state_path(),
        json!({"sessions": {}, "lastConsolidationAtMs": ms}),
    );

    let events = DaemonEventBus::new(64);
    let mut rx = events.subscribe();
    let calls = Arc::new(Mutex::new(vec![]));
    let embed_calls = Arc::new(Mutex::new(vec![]));
    let embed_calls_server = embed_calls.clone();
    let calls_server = calls.clone();
    let app = Router::new()
        .route(
            "/v1/chat/completions",
            post(move |Json(body): Json<Value>| {
                let calls = calls_server.clone();
                async move {
                    calls.lock().unwrap().push(body);
                    let payload = json!({"memories":[{"text":FACT_A}]});
                    let frame = json!({"id":"test","choices":[{"index":0,"delta":{"content":payload.to_string()},"finish_reason":null}]});
                    let end = json!({"id":"test","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]});
                    (
                        [("content-type", "text/event-stream")],
                        format!("data: {frame}\n\ndata: {end}\n\ndata: [DONE]\n\n"),
                    )
                }
            }),
        )
        .route(
            "/v1/embeddings",
            post(move |Json(body): Json<Value>| {
                let embed_calls = embed_calls_server.clone();
                async move {
                    let inputs = body["input"].as_array().cloned().unwrap_or_default();
                    embed_calls.lock().unwrap().push(inputs.len());
                    let data: Vec<Value> = (0..inputs.len())
                        .map(|i| json!({"index": i, "embedding": [1.0, 0.0]}))
                        .collect();
                    Json(json!({"data": data}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let base_url = format!("http://{}/v1", listener.local_addr().unwrap());
    let server = tokio::spawn(async { axum::serve(listener, app).await.unwrap() });

    let model_cfg = json!({"id":"small","provider":"openai","model_name":"small","base_url":base_url,"api_key":"fixture"});
    f.config
        .set_path(
            "ai",
            json!({"models":[model_cfg],"default_models":{"primary":"small","fast":"small"}}),
            &events,
        )
        .await
        .unwrap();
    write(
        &f.roots.global_memory_roots().config_file,
        json!({
            "cloud_embedding": {
                "enabled": true,
                "endpoint": base_url,
                "model": "fixture-embed",
                "batch_size": 8,
                "timeout_ms": 5000
            }
        }),
    );

    let stop = CancellationToken::new();
    let digest_model = ConfiguredDigestModel {
        catalog: DaemonModelCatalog::new(f.config.clone()),
        stop: stop.clone(),
    };
    sweep(&f.roots, &f.catalog, &digest_model, &events, now, false, &stop)
        .await
        .unwrap();

    let mut operations = Vec::new();
    while let Ok(evt) = rx.try_recv() {
        if evt.event == UPDATED {
            operations.push((
                evt.payload["operation"].as_str().unwrap_or("").to_string(),
                evt.payload.clone(),
            ));
        }
    }
    assert!(
        operations.iter().any(|(op, p)| op == "auto-digest" && p["written"] == 1),
        "expected auto-digest write event, got {operations:?}"
    );
    assert!(
        operations
            .iter()
            .any(|(op, p)| op == "embedding-backfill" && p["embedded"] == 1),
        "expected immediate embedding-backfill event on the same tick, got {operations:?}"
    );
    assert_eq!(embed_calls.lock().unwrap().as_slice(), &[1]);
    assert!(
        !f.persona.join(".git").exists(),
        "consolidation was not due and must not have run"
    );
    server.abort();
}
