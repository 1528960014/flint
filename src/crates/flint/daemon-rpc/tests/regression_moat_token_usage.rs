//! Black-box ledger regressions: historical producer files in an isolated user root,
//! writes and observations through the same JSON-RPC commands as the dashboard.
use flint_daemon_rpc::{
    ai_tools::{register_ai_tools_commands, AiToolsStore},
    config::ConfigStore,
    DaemonEventBus, DaemonRouter,
};
use serde_json::{json, Value};
use std::{fs, path::PathBuf, sync::Arc};
use uuid::Uuid;

const DAILY: &str = "data/token_usage/records/2025-05-03.json";
const PREVIOUS: &str = "data/token_usage/records/2025-05-02.json";
const OLD_DAILY: &str = "token_usage/records/2025-05-03.json";
const BEFORE: &str = "2025-05-03T15:59:59Z";
const MIDNIGHT: &str = "2025-05-03T16:00:00Z";
const LATER: &str = "2025-05-03T17:12:00Z";

struct UserRoot(PathBuf);

impl UserRoot {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("flint-token-moat-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn put(&self, relative: &str, document: Value) {
        let path = self.0.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, serde_json::to_vec(&document).unwrap()).unwrap();
    }

    fn open(&self) -> DaemonRouter {
        let config = Arc::new(ConfigStore::new(self.0.join("config/app.json")));
        let store = AiToolsStore::new(self.0.clone(), config);
        let mut router = DaemonRouter::new();
        register_ai_tools_commands(&mut router, Arc::new(store));
        router
    }
}

impl Drop for UserRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

async fn call(router: &DaemonRouter, method: &str, request: Value) -> Value {
    let response = router
        .dispatch(method, json!({"request": request}), DaemonEventBus::new(32))
        .await;
    assert!(response.error.is_none(), "{method}: {:?}", response.error);
    response
        .result
        .expect("successful RPC must return a result")
}

async fn stats(router: &DaemonRouter, granularity: &str) -> Value {
    call(
        router,
        "get_token_usage_statistics",
        json!({
            "timeRange":"all", "timeZone":"Asia/Shanghai", "granularity":granularity
        }),
    )
    .await
}

fn historical(session: &str, time: &str, input: u32, output: u32) -> Value {
    json!({
        "session_id":session, "turn_id":"turn", "model_config_id":"cfg",
        "effective_model_name":"wire-model", "timestamp":time,
        "input_tokens":input, "output_tokens":output, "total_tokens":input + output,
        "cached_tokens":0
    })
}

fn routed(mut row: Value, attempt: &str, binding: &str) -> Value {
    row["token_details"] = json!({"openbitfunModelRequest":{
        "version":1, "roundId":"round", "attemptId":attempt, "attemptIndex":1,
        "startedAt":row["timestamp"], "authentication":"api_key", "outcome":"completed",
        "usageKnown":true, "requestedModel":"wire-model", "responseModel":"served-model",
        "channel":{"modelConfigId":"cfg", "name":"Gateway", "protocol":"responses",
                   "bindingFingerprint":binding}
    }});
    row
}

// Select public wire fields without treating a missing field as JSON null.
fn columns(row: &Value, keys: &[&str]) -> Value {
    Value::Array(
        keys.iter()
            .map(|&k| {
                row.get(k)
                    .unwrap_or_else(|| panic!("missing {k}: {row}"))
                    .clone()
            })
            .collect(),
    )
}

fn rows(stats: &Value, list: &str, keys: &[&str]) -> Vec<Value> {
    stats[list]
        .as_array()
        .unwrap_or_else(|| panic!("missing array {list}"))
        .iter()
        .map(|r| columns(r, keys))
        .collect()
}

#[tokio::test]
async fn historical_pages_merge_once_across_replay_and_reopen() {
    let root = UserRoot::new();
    let mut day = routed(historical("archived", BEFORE, 12, 3), "shared", "one");
    day["cached_tokens"] = json!(6);
    day["cached_tokens_available"] = json!(true);
    let bare = historical("no-id", MIDNIGHT, 3, 2);
    root.put(DAILY, json!({"records":[day, bare]}));
    root.put(
        OLD_DAILY,
        json!({"records":[bare, historical("older", LATER, 4, 3)]}),
    );
    // Different model label prevents a weak fingerprint from concealing a broken attempt join.
    root.put(
        "token_usage.json",
        json!({"version":1,"records":[{
            "id":"archived-id","attemptId":"shared","effectiveModelName":"old-label",
            "timestamp":BEFORE,"sessionId":"archived","inputTokens":12,"outputTokens":3
        }]}),
    );
    root.put(
        PREVIOUS,
        json!({"records":[historical("previous-day", "2025-05-02T10:00:00Z", 6, 5)]}),
    );
    let paths = [PREVIOUS, DAILY, OLD_DAILY, "token_usage.json"];
    let original = paths.map(|p| fs::read(root.0.join(p)).unwrap());

    let router = root.open();
    let counters = [
        "totalRequests",
        "totalTokens",
        "totalCachedTokens",
        "totalSessions",
    ];
    assert_eq!(
        columns(&stats(&router, "day").await, &counters),
        json!([4, 38, 6, 4])
    );

    let mut replay = json!({
        "id":"retry-id","attemptId":"shared","timestamp":BEFORE,"sessionId":"archived",
        "effectiveModelName":"wire-model","inputTokens":12,"outputTokens":3
    });
    let saved = call(&router, "record_token_usage", replay.clone()).await;
    assert_eq!(
        columns(
            &saved,
            &["id", "attemptId", "cachedTokens", "bindingFingerprint"]
        ),
        json!(["archived-id", "shared", 6, "one"])
    );
    // Identical timestamp/model/counters but distinct strong identities: this IS a new call.
    replay["id"] = json!("new-id");
    replay["attemptId"] = json!("new-attempt");
    for _ in 0..2 {
        let saved = call(&router, "record_token_usage", replay.clone()).await;
        assert_eq!(saved["id"], "new-id");
    }
    assert_eq!(
        columns(&stats(&router, "day").await, &counters),
        json!([5, 53, 6, 4])
    );
    drop(router);
    assert_eq!(
        columns(&stats(&root.open(), "day").await, &counters),
        json!([5, 53, 6, 4])
    );
    // A read-time dedup alone must not hide extra writes, nor rewrite producer-owned files.
    let page: Value = serde_json::from_slice(
        &fs::read(
            root.0
                .join("data/token_usage/daemon-records/2025-05-03.00000000.json"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        rows(&page, "records", &["id", "attemptId"]),
        [json!(["new-id", "new-attempt"])]
    );
    assert_eq!(paths.map(|p| fs::read(root.0.join(p)).unwrap()), original);
}

#[tokio::test]
async fn model_attempt_sidecars_are_not_an_additional_usage_source() {
    let root = UserRoot::new();
    let receipt = routed(historical("billable", BEFORE, 7, 2), "attempt", "one");
    root.put(DAILY, json!({"records":[receipt]}));
    // The extra well-formed sidecar row makes an accidental recursive scan visible
    // even if the mirrored attempt itself would be collapsed by identity.
    root.put(
        "data/token_usage/records/model-attempts/2025-05-03.json",
        json!({"records":[
            receipt, routed(historical("sidecar-only", MIDNIGHT, 300, 40),"other-attempt","one")
        ]}),
    );
    let result = stats(&root.open(), "day").await;
    assert_eq!(
        columns(
            &result,
            &[
                "totalRequests",
                "totalInputTokens",
                "totalOutputTokens",
                "totalTokens",
                "totalSessions"
            ]
        ),
        json!([1, 7, 2, 9, 1])
    );
}

#[tokio::test]
async fn shanghai_midnight_splits_local_days_hours_and_hour_profile() {
    let root = UserRoot::new();
    root.put(
        DAILY,
        json!({"records":[historical("s",BEFORE,8,1),
        historical("s",MIDNIGHT,20,2),historical("s",LATER,30,3)]}),
    );
    let router = root.open();
    let day = stats(&router, "day").await;
    let hour = stats(&router, "hour").await;
    let keys = ["bucket", "inputTokens", "outputTokens", "totalTokens"];
    assert_eq!(
        rows(&day, "trend", &keys),
        [
            json!(["2025-05-02T16:00:00Z", 8, 1, 9]),
            json!(["2025-05-03T16:00:00Z", 50, 5, 55])
        ]
    );
    assert_eq!(
        rows(&hour, "trend", &keys),
        [
            json!(["2025-05-03T15:00:00Z", 8, 1, 9]),
            json!(["2025-05-03T16:00:00Z", 20, 2, 22]),
            json!(["2025-05-03T17:00:00Z", 30, 3, 33])
        ]
    );
    let mut profile = [0; 24];
    (profile[23], profile[0], profile[1]) = (9, 22, 33);
    assert_eq!(hour["hourOfDay"], json!(profile));
    assert_eq!(day["hourOfDay"], json!(profile));
}

#[tokio::test]
async fn cache_rate_weights_only_reported_input_and_distinguishes_zero_from_unknown() {
    let root = UserRoot::new();
    let mut hit = historical("hit", BEFORE, 32, 2);
    hit["cached_tokens"] = json!(8);
    hit["cached_tokens_available"] = json!(true);
    hit["cache_reported_input_tokens"] = json!(16);
    hit["cache_write_tokens"] = json!(3);
    let mut miss = historical("miss", MIDNIGHT, 48, 3);
    miss["cached_tokens_available"] = json!(true);
    let unavailable = historical("unreported", LATER, 64, 4);
    root.put(DAILY, json!({"records":[hit,miss,unavailable]}));
    let result = stats(&root.open(), "hour").await;
    assert_eq!(
        columns(
            &result,
            &[
                "totalInputTokens",
                "totalCachedTokens",
                "totalCacheWriteTokens",
                "totalCacheReportedInputTokens",
                "cacheHitRate"
            ]
        ),
        json!([144, 8, 3, 64, 0.125])
    );
    assert_eq!(
        rows(
            &result,
            "trend",
            &["cacheReadTokens", "cacheWriteTokens", "cacheHitRate"]
        ),
        [json!([8, 3, 0.5]), json!([0, 0, 0.0]), json!([0, 0, null])]
    );
}

#[tokio::test]
async fn assistant_and_channel_attribution_uses_receipts_and_session_ownership() {
    let root = UserRoot::new();
    root.put(
        "flint-home/projects/project/sessions/owned/metadata.json",
        json!({"sessionId":"owned","workspaceId":"workspace"}),
    );
    root.put(
        "data/workspace_data.json",
        json!({"workspaces":{"workspace":{"id":"workspace","assistantId":"assistant-a"}}}),
    );
    root.put(
        DAILY,
        json!({"records":[
            routed(historical("owned",BEFORE,8,2),"first","one"),
            routed(historical("owned",MIDNIGHT,28,2),"second","two"),
            historical("owned",LATER,3,1),
            routed(historical("unowned",LATER,6,1),"third","one")
        ]}),
    );
    let router = root.open();
    // Frozen ownership beats the session's workspace mapping. Same displayed channel
    // and model are deliberately shared across assistants and across bindings.
    call(&router,"record_token_usage",json!({
        "id":"fourth","timestamp":MIDNIGHT,"sessionId":"owned","assistantId":"assistant-b",
        "inputTokens":16,"outputTokens":4,"responseModel":"served-model",
        "modelConfigId":"cfg","channelName":"Gateway","bindingFingerprint":"one","protocol":"responses"
    })).await;
    let result = stats(&router, "day").await;
    assert_eq!(
        columns(&result, &["totalRequests", "totalTokens", "totalSessions"]),
        json!([5, 71, 2])
    );
    let owners = rows(
        &result,
        "byAssistant",
        &["key", "requests", "tokens", "sessions"],
    );
    assert_eq!(owners.len(), 2, "{owners:?}");
    for expected in [
        json!(["assistant-a", 3, 44, 1]),
        json!(["assistant-b", 1, 20, 1]),
    ] {
        assert!(
            owners.contains(&expected),
            "missing {expected} in {owners:?}"
        );
    }
    let routes = rows(
        &result,
        "byAssistantChannel",
        &["assistantKey", "channelKey", "name", "requests", "tokens"],
    );
    assert_eq!(routes.len(), 3, "{routes:?}");
    for expected in [
        json!(["assistant-a", "channel:cfg:one", "served-model", 1, 10]),
        json!(["assistant-a", "channel:cfg:two", "served-model", 1, 30]),
        json!(["assistant-b", "channel:cfg:one", "served-model", 1, 20]),
    ] {
        assert!(
            routes.contains(&expected),
            "missing {expected} in {routes:?}"
        );
    }
}

// The headless daemon is the integration target with both the public harness
// extension and the host-path registration API. Drive the real before-turn
// hook here rather than adding a cyclic dependency from memory2 to harness.
mod incremental_memory {
    use super::UserRoot;
    use flint_daemon_rpc::config::FlintStorageRoots;
    use flint_harness::extensions::{Memory2Extension, Memory2ExtensionConfig};
    use flint_kernel::{BeforeTurnInput, KernelExtension};
    use flint_memory2::{MarkdownStore, MemoryEngine, MemoryRememberRequest, MemoryScope};
    use std::sync::{Arc, OnceLock, Weak};

    async fn turn(ext: &Memory2Extension, session: &str, n: u64, text: &str) -> Vec<String> {
        let mut input = BeforeTurnInput {
            session_id: session.into(),
            turn_id: format!("{session}-{n}"),
            turn_index: n,
            user_text: text.into(),
            prepended_notes: Vec::new(),
            abort_reason: None,
        };
        ext.before_turn(&mut input).await;
        assert_eq!(input.user_text, text);
        assert!(input.abort_reason.is_none());
        input.prepended_notes
    }

    #[tokio::test]
    async fn repeat_queries_inject_only_new_facts_and_do_not_consume_another_sessions_recall() {
        let temp = UserRoot::new();
        let paths = Arc::new(FlintStorageRoots::from_test_root(temp.0.clone()));
        static PATHS: OnceLock<Weak<FlintStorageRoots>> = OnceLock::new();
        assert!(PATHS.set(Arc::downgrade(&paths)).is_ok());
        flint_host_paths::register_host_paths_resolver(|| {
            Ok(PATHS
                .get()
                .and_then(Weak::upgrade)
                .ok_or("recall fixture not active")?)
        });
        // Fail closed before opening any memory, even if another host registered first.
        assert_eq!(
            flint_host_paths::try_resolve_host_paths()
                .unwrap()
                .product_home_dir(),
            paths.product_home_dir
        );
        for mode in ["standard", "research"] {
            let workspace = temp.0.join(mode);
            let cfg = Memory2ExtensionConfig::for_workspace(workspace.clone());
            let ext = if mode == "research" {
                Memory2Extension::search_only(cfg)
            } else {
                Memory2Extension::new(cfg)
            };
            let roots =
                MemoryEngine::default_roots(Some(&workspace), None, Some("current")).unwrap();
            let store = MarkdownStore::new(roots);
            let remember = |text: &str| {
                store
                    .remember(&MemoryRememberRequest {
                        text: text.into(),
                        scope: Some(MemoryScope::Project),
                        ..Default::default()
                    })
                    .unwrap()
            };
            let first_fact = "Telemetry calibration uses an amber reference.";
            let later_fact = "Telemetry calibration now also records drift.";
            remember(first_fact);
            let query = "telemetry calibration";
            let first = turn(&ext, "current", 0, query).await;
            assert_eq!(first.len(), 1);
            assert!(first[0].contains(first_fact));
            assert!(turn(&ext, "current", 1, query).await.is_empty());

            // A growing Markdown file changes the stamp even on coarse-mtime
            // filesystems. No sleeps, embeddings, or engine-mediated write.
            remember(later_fact);
            assert!(turn(&ext, "current", 2, "Thanks!").await.is_empty());
            let delta = turn(&ext, "current", 3, query).await;
            assert_eq!(delta.len(), 1);
            assert!(
                delta[0].contains(later_fact) && !delta[0].contains(first_fact),
                "{}",
                delta[0]
            );
            assert!(!delta[0].contains("# Memory ("));
            assert!(turn(&ext, "current", 4, query).await.is_empty());
            let other = turn(&ext, "different", 0, query).await;
            assert_eq!(other.len(), 1);
            assert!(other[0].contains(first_fact) && other[0].contains(later_fact));
        }
    }
}
