//! Integration regression moat for `flint-daemon-rpc`:
//! - Structured parameter validation errors without panics across config, bootstrap, and native RPC commands
//! - Standard JSON-RPC 2.0 error codes (`ERR_PARSE`, `ERR_INVALID_REQUEST`, `ERR_METHOD_NOT_FOUND`, `ERR_COMMAND_FAILED`)
//! - High-concurrency read/write isolation without deadlock, lost updates, or corrupted JSON persistence

use flint_daemon_rpc::{
    config::{register_config_commands, ConfigStore},
    flint_native::{register_flint_native_commands, FlintNativeStore},
    register_bootstrap_commands, run_ndjson_server, DaemonEventBus, DaemonRouter,
    ERR_COMMAND_FAILED, ERR_INVALID_REQUEST, ERR_METHOD_NOT_FOUND, ERR_PARSE, JSONRPC_VERSION,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::task::JoinSet;

fn build_regression_router(root: &std::path::Path) -> (Arc<DaemonRouter>, Arc<ConfigStore>) {
    let config_store = Arc::new(ConfigStore::new(root.join("config").join("app.json")));
    let native_store = Arc::new(FlintNativeStore::new(root.join("native")));
    let mut router = DaemonRouter::new();
    register_bootstrap_commands(&mut router, "1.0.0-test");
    register_config_commands(&mut router, Arc::clone(&config_store));
    register_flint_native_commands(&mut router, native_store);
    (Arc::new(router), config_store)
}

async fn read_frame(
    reader: &mut tokio::io::Lines<BufReader<tokio::io::DuplexStream>>,
) -> Value {
    let line = tokio::time::timeout(Duration::from_secs(5), reader.next_line())
        .await
        .expect("timed out waiting for NDJSON frame")
        .expect("stream read IO error")
        .expect("unexpected EOF before NDJSON frame");
    serde_json::from_str(&line).expect("server emitted invalid JSON frame")
}

#[tokio::test]
async fn unknown_methods_and_invalid_parameters_return_structured_errors_without_panicking() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (router, _config_store) = build_regression_router(dir.path());
    let events = DaemonEventBus::new(64);

    // 1. Unknown command returns standard JSON-RPC -32601 (ERR_METHOD_NOT_FOUND).
    let unknown = router
        .dispatch_with_id(
            "req-unknown".to_string(),
            "flint_definitely_not_a_real_command",
            json!({}),
            events.clone(),
        )
        .await;
    assert_eq!(unknown.jsonrpc, JSONRPC_VERSION);
    assert_eq!(unknown.id, "req-unknown");
    assert!(unknown.result.is_none());
    let unknown_err = unknown.error.expect("unknown method must return RpcErrorObject");
    assert_eq!(unknown_err.code, ERR_METHOD_NOT_FOUND);
    assert!(
        unknown_err.message.contains("flint_definitely_not_a_real_command"),
        "unexpected error message: {}",
        unknown_err.message
    );

    // 2. Empty / malformed config paths & missing parameters return ERR_COMMAND_FAILED (-32000), never panic.
    let bad_calls: Vec<(&str, Value, &str)> = vec![
        ("check_path_exists", json!({}), "Missing 'path'"),
        ("set_config", json!({ "request": {} }), "Missing 'path'"),
        (
            "set_config",
            json!({ "request": { "path": "app.theme" } }),
            "Missing 'value'",
        ),
        (
            "set_config",
            json!({ "request": { "path": "   ", "value": true } }),
            "must not be empty",
        ),
        (
            "set_config",
            json!({ "request": { "path": "app..broken", "value": 1 } }),
            "Invalid config path",
        ),
        (
            "get_configs",
            json!({ "request": { "paths": "not-an-array" } }),
            "Missing 'paths'",
        ),
        (
            "get_configs",
            json!({ "request": { "paths": ["app.theme", 42] } }),
            "must be strings",
        ),
        (
            "reset_config",
            json!({ "request": { "path": "   " } }),
            "non-empty config path",
        ),
        (
            "flint_item_create",
            json!({ "request": { "unexpected": true } }),
            "Invalid request parameters",
        ),
        (
            "flint_item_comment",
            json!({ "request": { "itemId": "item-1", "body": "hi", "author": "spoofed_role" } }),
            "Invalid item author",
        ),
        (
            "flint_item_events",
            json!({ "request": { "itemId": "item-1", "after": 1, "newest": true } }),
            "Cannot combine forward and backward paging",
        ),
        (
            "memory_workbench_search",
            json!({ "request": { "limit": "bad-type" } }),
            "Invalid request parameters",
        ),
    ];

    for (index, (method, params, expected_substr)) in bad_calls.into_iter().enumerate() {
        let id = format!("bad-{index}");
        let res = router
            .dispatch_with_id(id.clone(), method, params, events.clone())
            .await;
        assert_eq!(res.id, id);
        assert!(
            res.result.is_none(),
            "method '{method}' unexpectedly succeeded: {:?}",
            res.result
        );
        let err = res
            .error
            .unwrap_or_else(|| panic!("method '{method}' must return structured error"));
        assert_eq!(
            err.code, ERR_COMMAND_FAILED,
            "method '{method}' returned wrong code: {err:?}"
        );
        assert!(
            err.message.contains(expected_substr),
            "method '{method}' error '{}' did not contain '{expected_substr}'",
            err.message
        );
    }
}

#[tokio::test]
async fn unreadable_config_file_refuses_blind_overwrites_until_repaired() {
    let dir = tempfile::tempdir().expect("tempdir");
    let config_path = dir.path().join("config").join("app.json");
    std::fs::create_dir_all(config_path.parent().expect("config parent")).expect("mkdir");
    std::fs::write(&config_path, "{ corrupted json without closing brace").expect("write corrupt");

    let (router, _store) = build_regression_router(dir.path());
    let events = DaemonEventBus::new(32);

    let failed_write = router
        .dispatch(
            "set_config",
            json!({ "request": { "path": "app.theme", "value": "dark" } }),
            events.clone(),
        )
        .await;
    let err = failed_write
        .error
        .expect("corrupt config file must refuse silent overwrite");
    assert_eq!(err.code, ERR_COMMAND_FAILED);
    assert!(
        err.message.contains("Refusing to overwrite unreadable config file"),
        "unexpected error: {}",
        err.message
    );

    // Repair the file on disk and verify subsequent set_config recovers cleanly without restart.
    std::fs::write(&config_path, r#"{"existing":"kept"}"#).expect("repair config");
    let recovered_write = router
        .dispatch(
            "set_config",
            json!({ "request": { "path": "app.theme", "value": "dark" } }),
            events.clone(),
        )
        .await;
    assert!(
        recovered_write.error.is_none(),
        "repaired config write failed: {:?}",
        recovered_write.error
    );

    let all = router
        .dispatch("get_all_config", json!({}), events)
        .await
        .result
        .expect("get_all_config result");
    assert_eq!(all["existing"], "kept");
    assert_eq!(all["app"]["theme"], "dark");
}

#[tokio::test]
async fn concurrent_config_and_item_reads_and_writes_stay_isolated_without_deadlock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (router, config_store) = build_regression_router(dir.path());
    let events = DaemonEventBus::new(256);

    // Seed baseline keys so readers always hit valid paths during concurrent mutations.
    let seed = router
        .dispatch(
            "set_config",
            json!({ "request": { "path": "concurrency.seed", "value": "ready" } }),
            events.clone(),
        )
        .await;
    assert!(seed.error.is_none(), "seed write failed: {:?}", seed.error);

    let mut tasks = JoinSet::new();

    // 12 concurrent config writers targeting distinct leaf keys under `concurrency.slots.*`
    for idx in 0..12usize {
        let router = Arc::clone(&router);
        let events = events.clone();
        tasks.spawn(async move {
            let res = router
                .dispatch(
                    "set_config",
                    json!({
                        "request": {
                            "path": format!("concurrency.slots.slot_{idx}"),
                            "value": idx
                        }
                    }),
                    events,
                )
                .await;
            assert!(res.error.is_none(), "writer {idx} failed: {:?}", res.error);
        });
    }

    // 24 concurrent config readers interleaving with atomic writes
    for idx in 0..24usize {
        let router = Arc::clone(&router);
        let events = events.clone();
        tasks.spawn(async move {
            let res = router
                .dispatch(
                    "get_config",
                    json!({ "request": { "path": "concurrency.seed" } }),
                    events,
                )
                .await;
            assert!(res.error.is_none(), "reader {idx} failed: {:?}", res.error);
            assert_eq!(res.result, Some(json!("ready")));
        });
    }

    // 8 concurrent SQLite WAL item writers + 8 concurrent item list readers
    for idx in 0..8usize {
        let router = Arc::clone(&router);
        let events = events.clone();
        tasks.spawn(async move {
            let res = router
                .dispatch(
                    "flint_item_create",
                    json!({
                        "request": {
                            "title": format!("Concurrent item {idx}")
                        }
                    }),
                    events,
                )
                .await;
            assert!(res.error.is_none(), "item writer {idx} failed: {:?}", res.error);
        });
    }

    for idx in 0..8usize {
        let router = Arc::clone(&router);
        let events = events.clone();
        tasks.spawn(async move {
            let res = router
                .dispatch(
                    "flint_item_list",
                    json!({ "request": { "all": true } }),
                    events,
                )
                .await;
            assert!(res.error.is_none(), "item reader {idx} failed: {:?}", res.error);
            assert!(
                res.result.as_ref().is_some_and(Value::is_array),
                "flint_item_list must return a JSON array"
            );
        });
    }

    tokio::time::timeout(Duration::from_secs(15), async {
        while let Some(joined) = tasks.join_next().await {
            joined.expect("concurrent RPC task panicked");
        }
    })
    .await
    .expect("concurrent read/write RPC workload deadlocked or timed out");

    // Verify zero lost config updates both in memory and after reloading from disk.
    let reloaded = config_store
        .reload()
        .await
        .expect("reloading persisted config after concurrent writes");
    assert_eq!(reloaded["concurrency"]["seed"], "ready");
    for idx in 0..12usize {
        assert_eq!(
            reloaded["concurrency"]["slots"][format!("slot_{idx}")],
            json!(idx),
            "lost concurrent config write for slot_{idx}"
        );
    }

    // Verify all 8 concurrent items survived SQLite WAL persistence.
    let items_res = router
        .dispatch(
            "flint_item_list",
            json!({ "request": { "all": true } }),
            events,
        )
        .await;
    assert!(items_res.error.is_none());
    let items = items_res
        .result
        .expect("items result")
        .as_array()
        .expect("items array")
        .len();
    assert_eq!(items, 8, "all 8 concurrent item writes must be persisted");
}

#[tokio::test]
async fn ndjson_wire_protocol_enforces_standard_error_codes_and_concurrent_request_isolation() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (router, _store) = build_regression_router(dir.path());
    let events = DaemonEventBus::new(64);

    let (mut client_in, server_in) = tokio::io::duplex(16 * 1024);
    let (server_out, client_out) = tokio::io::duplex(16 * 1024);
    let mut reader = BufReader::new(client_out).lines();

    let server_task = tokio::spawn(run_ndjson_server(
        BufReader::new(server_in),
        server_out,
        Arc::clone(&router),
        events,
    ));

    // First frame must always be `flint://daemon-ready`.
    let ready = read_frame(&mut reader).await;
    assert_eq!(ready["method"], "host/event");
    assert_eq!(ready["params"]["event"], "flint://daemon-ready");

    // Send malformed JSON, wrong jsonrpc version, unknown method, valid write, valid read, and ping in one burst.
    let burst = concat!(
        "{not valid json\n",
        r#"{"jsonrpc":"1.0","id":"bad-ver","method":"daemon_ping","params":{}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":"unk-1","method":"no_such_rpc","params":{}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":"ping-1","method":"daemon_ping","params":{}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":"set-1","method":"set_config","params":{"request":{"path":"wire.ok","value":true}}}"#,
        "\n",
        r#"{"jsonrpc":"2.0","id":"bad-set","method":"set_config","params":{"request":{"path":""}}}"#,
        "\n"
    );
    client_in
        .write_all(burst.as_bytes())
        .await
        .expect("write NDJSON burst");
    client_in.flush().await.expect("flush NDJSON burst");

    let mut replies: HashMap<String, Value> = HashMap::new();
    let mut parse_error_seen = false;
    while replies.len() < 5 || !parse_error_seen {
        let frame = read_frame(&mut reader).await;
        if frame.get("method").is_some() {
            // Skip async host/event notifications (e.g. `config://changed`).
            continue;
        }
        let id = frame["id"].as_str().unwrap_or_default().to_string();
        if id.is_empty() && frame["error"]["code"] == json!(ERR_PARSE) {
            parse_error_seen = true;
            continue;
        }
        replies.insert(id, frame);
    }

    assert!(parse_error_seen, "malformed JSON must return ERR_PARSE");
    assert_eq!(replies["bad-ver"]["error"]["code"], json!(ERR_INVALID_REQUEST));
    assert_eq!(replies["unk-1"]["error"]["code"], json!(ERR_METHOD_NOT_FOUND));
    assert_eq!(replies["ping-1"]["result"]["pong"], json!(true));
    assert!(replies["set-1"]["error"].is_null());
    assert_eq!(replies["bad-set"]["error"]["code"], json!(ERR_COMMAND_FAILED));

    // Close client input stream and verify server drains cleanly without hanging.
    drop(client_in);
    tokio::time::timeout(Duration::from_secs(5), server_task)
        .await
        .expect("NDJSON server hung on EOF shutdown")
        .expect("NDJSON server task panicked")
        .expect("NDJSON server returned IO error");
}
