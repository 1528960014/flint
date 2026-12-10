use std::{future::Future, path::Path, sync::Arc, time::Duration};

use flint_memory2::engine::InMemorySecretStore;
use rusqlite::{Connection, TransactionBehavior};
use tempfile::TempDir;
use tokio::sync::oneshot;

use super::{LedgerOnlyMergeExecutor, SuperAgentCoordinator};
use crate::memory_bridge::ChiefMemoryBridge;
use crate::store::SuperAgentStore;
use crate::types::{
    ApprovalDecision, ApprovalStatus, DispatchMissionRequest, WorkerHandoff, WorkerRunStatus,
};

fn running_readonly_worker() -> (TempDir, SuperAgentCoordinator, WorkerHandoff) {
    let dir = TempDir::new().unwrap();
    let store = SuperAgentStore::at(dir.path().join("ledger.db"));
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        dir.path().join("chief"),
        Arc::new(InMemorySecretStore::new()),
    );
    let coord = SuperAgentCoordinator::new(store, memory, Arc::new(LedgerOnlyMergeExecutor));
    let worker = coord
        .dispatch_mission(DispatchMissionRequest {
            lead_assistant_id: "lead".into(),
            title: "Offline research".into(),
            template_ids: vec!["researcher".into()],
            ..Default::default()
        })
        .unwrap()
        .workers
        .remove(0);
    let claimed = coord.claim_runnable_workers().unwrap();
    assert!(claimed.iter().any(|(w, _)| w.id == worker.id));
    assert!(coord.begin_worker(&worker.id).unwrap());
    let handoff = WorkerHandoff {
        worker_id: worker.id,
        summary: "Work complete".into(),
        ..Default::default()
    };
    (dir, coord, handoff)
}

// WAL permits reads; BEGIN IMMEDIATE makes the actual settle/claim write wait.
// Only another task on the same Tokio worker can tell the writer to release.
// An inline SQLite wait would starve that task and hit SQLite's busy timeout.
async fn with_contended_writer<T>(
    path: &Path,
    operation: impl Future<Output = anyhow::Result<T>>,
) -> T {
    let path = path.to_owned();
    let (locked_tx, locked_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let writer = tokio::task::spawn_blocking(move || {
        let mut db = Connection::open(path).unwrap();
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        locked_tx.send(()).unwrap();
        release_rx.blocking_recv().unwrap();
        tx.rollback().unwrap();
    });
    locked_rx.await.unwrap();
    let unlock = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        release_tx.send(()).unwrap();
    });
    let result = operation.await;
    unlock.await.unwrap();
    writer.await.unwrap();
    result.expect("async ledger operation starved the task releasing the SQLite writer")
}

#[tokio::test(flavor = "current_thread")]
async fn handoff_yields_to_the_task_releasing_the_sqlite_writer() {
    let (_dir, coord, handoff) = running_readonly_worker();
    let worker_id = handoff.worker_id.clone();
    let approval = with_contended_writer(
        coord.store().path(),
        coord.record_worker_handoff(handoff, None),
    )
    .await;

    assert_eq!(approval.status, ApprovalStatus::Pending);
    let worker = coord.store().get_worker(&worker_id).unwrap().unwrap();
    assert_eq!(worker.status, WorkerRunStatus::ReadyForApproval);
}

#[tokio::test(flavor = "current_thread")]
async fn approval_yields_to_the_task_releasing_the_sqlite_writer() {
    let (_dir, coord, handoff) = running_readonly_worker();
    let worker_id = handoff.worker_id.clone();
    let approval = coord.record_worker_handoff(handoff, None).await.unwrap();
    coord.runtime_finished(&worker_id).unwrap();
    let ids = [approval.id];
    let batch = with_contended_writer(
        coord.store().path(),
        coord.resolve_approvals(&ids, ApprovalDecision::Approve, None),
    )
    .await;

    assert_eq!((batch.approved_count, batch.failed_count), (1, 0));
    assert_eq!(batch.results[0].status, ApprovalStatus::Approved);
    let worker = coord.store().get_worker(&worker_id).unwrap().unwrap();
    assert_eq!(worker.status, WorkerRunStatus::Completed);
}
