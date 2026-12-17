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

#[tokio::test(flavor = "current_thread")]
async fn overview_yields_to_the_task_releasing_the_sqlite_writer() {
    let (dir, setup_coord, _handoff) = running_readonly_worker();
    let path = setup_coord.store().path().to_owned();
    // Drop the setup coordinator so no other WAL connection stays open while the
    // holder acquires `PRAGMA locking_mode = EXCLUSIVE` (SQLite refuses exclusive
    // WAL takeover if another connection to the same WAL file is still open).
    drop(setup_coord);

    // Open a fresh coordinator pointed at the same ledger DB; its pooled SQLite
    // connection opens lazily inside `overview()`, so it genuinely contends on the
    // exclusive lock held below.
    let store = SuperAgentStore::at(&path);
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        dir.path().join("chief"),
        Arc::new(InMemorySecretStore::new()),
    );
    let coord = SuperAgentCoordinator::new(store, memory, Arc::new(LedgerOnlyMergeExecutor));

    // `overview()` only executes SELECTs, which WAL allows alongside `BEGIN IMMEDIATE`
    // (and even plain `BEGIN EXCLUSIVE` in WAL mode). Force `PRAGMA locking_mode =
    // EXCLUSIVE` + `BEGIN EXCLUSIVE` with a write-side statement so SQLite truly
    // takes the WAL exclusive lock across all other connections; any subsequent
    // read on `coord.store()` then blocks until the holder drops its connection.
    let (locked_tx, locked_rx) = oneshot::channel();
    let (release_tx, release_rx) = oneshot::channel();
    let released = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let released_writer = Arc::clone(&released);
    let holder_path = path.clone();
    let holder = tokio::task::spawn_blocking(move || {
        let mut db = Connection::open(holder_path).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        let mode: String = db
            .query_row("PRAGMA locking_mode = EXCLUSIVE", [], |row| row.get(0))
            .unwrap();
        assert!(
            mode.eq_ignore_ascii_case("exclusive"),
            "expected EXCLUSIVE locking_mode, got {mode}"
        );
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Exclusive)
            .unwrap();
        // Execute a write-side no-op statement inside the exclusive transaction so
        // SQLite acquires the WAL exclusive lock that blocks even read-only SELECTs
        // on other connections (including `coord.overview()`).
        tx.execute("DELETE FROM global_timeline WHERE 1 = 0", [])
            .unwrap();
        locked_tx.send(()).unwrap();
        release_rx.blocking_recv().unwrap();
        released_writer.store(true, std::sync::atomic::Ordering::Release);
        tx.rollback().unwrap();
        drop(db);
    });
    locked_rx.await.unwrap();
    let unlock = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        release_tx.send(()).unwrap();
    });
    let overview = coord
        .overview()
        .await
        .expect("overview() starved the task releasing the exclusive SQLite lock");
    // Prove `overview()` genuinely waited for the exclusive lock to be released
    // rather than bypassing contention via WAL snapshot reads. If `spawn_blocking`
    // were removed from `overview_for`, `overview()` would block the `current_thread`
    // worker, starve `unlock`, and fail with SQLITE_BUSY.
    assert!(
        released.load(std::sync::atomic::Ordering::Acquire),
        "overview() finished before the exclusive SQLite lock was released"
    );
    unlock.await.unwrap();
    holder.await.unwrap();
    assert!(!overview.missions.is_empty());
    assert!(!overview.workers.is_empty());
}
