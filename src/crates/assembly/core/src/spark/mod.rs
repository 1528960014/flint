//! Thin Core adapter over the zero-dependency `flint-spark-runtime` kernel.
//!
//! Only host-specific bridges live here (workspace registration for agent runs,
//! and forwarding worker events onto the global event bus).

#[cfg(feature = "workspace-runtime")]
pub mod agent_workspace;

pub use flint_spark_runtime::*;

use crate::infrastructure::events::{emit_global_event, BackendEvent};
use serde_json::json;
use std::sync::Arc;

/// Forwards Spark JS worker events onto the global backend event bus.
pub struct CoreSparkWorkerEventSink;

impl SparkWorkerEventSink for CoreSparkWorkerEventSink {
    fn emit_worker_event<'a>(&'a self, event: SparkWorkerEvent) -> SparkWorkerEventFuture<'a> {
        Box::pin(async move {
            let _ = emit_global_event(BackendEvent::Custom {
                event_name: "spark-worker-event".to_string(),
                payload: json!({
                    "sparkId": event.app_id,
                    "appId": event.app_id,
                    "event": event.event,
                    "data": event.data,
                }),
            })
            .await;
        })
    }
}

/// Convenience helper to construct a `SparkWorkerPool` wired to Core's global event bus.
pub fn new_core_spark_worker_pool(
    sparks_dir: std::path::PathBuf,
    worker_host_path: std::path::PathBuf,
) -> SparkWorkerPoolResult<SparkWorkerPool> {
    SparkWorkerPool::new(
        sparks_dir,
        worker_host_path,
        Some(Arc::new(CoreSparkWorkerEventSink)),
    )
}
