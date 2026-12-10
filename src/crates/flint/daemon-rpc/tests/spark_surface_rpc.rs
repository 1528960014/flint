//! The production Spark web host is a process-wide singleton. A separate test
//! binary keeps unrelated router fixtures from replacing the bus during this
//! real RPC round trip; no mock bridge or serialized workspace suite is needed.
use flint_daemon_rpc::{
    flint_native::{register_flint_native_commands, FlintNativeStore},
    spark_runtime_bridge::spark_surface_bridge::{self, SPARK_WEB_REQUEST_EVENT},
    DaemonEventBus, DaemonRouter,
};
use openbitfun_core::service::host_bridges::miniapp_surface::MiniAppWebCommand;
use serde_json::json;
use std::sync::Arc;

#[tokio::test]
async fn spark_surface_rpc_commands_drive_real_bridge_roundtrip_and_detach() {
    let dir = tempfile::tempdir().expect("fixture root");
    let store = Arc::new(FlintNativeStore::new(dir.path().to_path_buf()));
    let mut router = DaemonRouter::new();
    register_flint_native_commands(&mut router, Arc::clone(&store));
    let events = DaemonEventBus::new(64);
    spark_surface_bridge::install_global_host(store.sparks_dir().to_path_buf(), events.clone());

    // Mark ready via RPC command
    let ready_res = router
        .dispatch(
            "flint_spark_surface_mark_ready",
            json!({ "request": { "ready": true } }),
            events.clone(),
        )
        .await;
    assert!(ready_res.error.is_none());
    assert!(spark_surface_bridge::is_ready());

    // Start a real bridge execute request and complete it via `flint_spark_surface_report_result`
    let mut rx = events.subscribe();
    let exec_task = tokio::spawn(async move {
        spark_surface_bridge::global()
            .execute_command(MiniAppWebCommand::new("demo-spark", None, "inspect", None))
            .await
    });

    let emitted = tokio::time::timeout(spark_surface_bridge::EXECUTE_TIMEOUT, rx.recv())
        .await
        .expect("first Spark request was not emitted")
        .expect("receive spark-web-request event");
    assert_eq!(emitted.event, SPARK_WEB_REQUEST_EVENT);
    let req_id = emitted.payload["requestId"]
        .as_str()
        .expect("requestId")
        .to_string();

    let report_res = router
        .dispatch(
            "flint_spark_surface_report_result",
            json!({
                "request": {
                    "requestId": req_id,
                    "success": true,
                    "result": { "title": "Demo Spark", "nodeCount": 5 }
                }
            }),
            events.clone(),
        )
        .await;
    assert!(report_res.error.is_none());

    let outcome = exec_task.await.unwrap().expect("execute resolved");
    assert_eq!(outcome["title"], "Demo Spark");
    assert_eq!(outcome["nodeCount"], 5);

    // Detaching via `flint_spark_surface_mark_ready(false)` fails pending waiters
    let inflight = tokio::spawn(async move {
        spark_surface_bridge::global()
            .execute_command(MiniAppWebCommand::new("demo-spark", None, "read", None))
            .await
    });
    let second = tokio::time::timeout(spark_surface_bridge::EXECUTE_TIMEOUT, rx.recv())
        .await
        .expect("second Spark request was not emitted")
        .expect("receive second request");
    assert_eq!(second.event, SPARK_WEB_REQUEST_EVENT);

    let detach_res = router
        .dispatch(
            "flint_spark_surface_mark_ready",
            json!({ "request": { "ready": false } }),
            events,
        )
        .await;
    assert!(detach_res.error.is_none());
    assert!(!spark_surface_bridge::is_ready());

    let detached_err = inflight
        .await
        .unwrap()
        .expect_err("inflight call must fail on detach");
    assert!(
        detached_err.starts_with("SURFACE_UNAVAILABLE:"),
        "err={detached_err}"
    );
}
