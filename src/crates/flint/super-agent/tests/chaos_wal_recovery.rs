//! Chaos SQLite WAL Kill-Recovery Suite for `flint-super-agent` (Lane 13).
//!
//! Stress-tests `SuperAgentStore`, `ChiefMemoryBridge`, and `SuperAgentCoordinator`
//! under 10 consecutive crash/kill cycles with:
//! - Concurrent multi-connection writes (missions, workers, structured events,
//!   handoffs, assistant profile increments)
//! - Uncheckpointed WAL retention (held reader snapshot + abrupt writer drop /
//!   corrupted trailing uncommitted WAL frame simulation / multi-process style reopen)
//! - Strict `PRAGMA integrity_check` == `"ok"` and `PRAGMA foreign_key_check` == empty
//! - Exact durability & zero-drift accounting between committed missions/handoffs/events
//!   and assistant capability profile counters (`total_completed`, `total_failed`, `total_rejected`).

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Barrier};

use flint_memory2::engine::InMemorySecretStore;
use flint_super_agent::{
    ApprovalDecision, ApprovalStatus, ChiefMemoryBridge, DigestCategory, DispatchMissionRequest,
    HandoffOutcome, LedgerOnlyMergeExecutor, SuperAgentCoordinator, SuperAgentStore, WorkerHandoff,
    WorkerRunStatus,
};
use rusqlite::{Connection, TransactionBehavior};
use tempfile::TempDir;

const CHAOS_KILL_ROUNDS: usize = 10;
const WRITER_THREADS_PER_ROUND: usize = 4;
const EVENTS_PER_THREAD_PER_ROUND: usize = 12;

fn assert_sqlite_integrity(db_path: &Path) {
    let conn = Connection::open(db_path).expect("reopen SQLite DB for integrity_check");
    let mode: String = conn
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))
        .expect("query journal_mode");
    assert!(
        mode.eq_ignore_ascii_case("wal"),
        "SuperAgentStore must stay in WAL mode across crash cycles, got {mode}"
    );

    let mut stmt = conn
        .prepare("PRAGMA integrity_check")
        .expect("prepare integrity_check");
    let checks: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .expect("run integrity_check")
        .collect::<Result<_, _>>()
        .expect("collect integrity_check rows");
    assert_eq!(
        checks,
        vec!["ok".to_string()],
        "SQLite integrity_check failed: {checks:?}"
    );

    let mut fk_stmt = conn
        .prepare("PRAGMA foreign_key_check")
        .expect("prepare foreign_key_check");
    let fk_violations: Vec<String> = fk_stmt
        .query_map([], |row| row.get::<_, String>(0))
        .expect("run foreign_key_check")
        .collect::<Result<_, _>>()
        .expect("collect foreign_key_check rows");
    assert!(
        fk_violations.is_empty(),
        "SQLite foreign_key_check reported violations: {fk_violations:?}"
    );
}

/// Query every `id` from `global_timeline` directly via rusqlite so verification
/// never hits `SuperAgentStore::list_timeline`'s `limit.clamp(1, 200)` cap.
fn query_all_timeline_ids(db_path: &Path) -> HashSet<String> {
    let conn = Connection::open(db_path).expect("open SQLite DB for full global_timeline audit");
    let mut stmt = conn
        .prepare("SELECT id FROM global_timeline")
        .expect("prepare full global_timeline id scan");
    stmt.query_map([], |row| row.get::<_, String>(0))
        .expect("query full global_timeline ids")
        .collect::<Result<HashSet<String>, _>>()
        .expect("collect full global_timeline ids")
}

/// Verify recovered state (missions, ghost-row absence, full `global_timeline`,
/// and exact assistant capability profile counters) against the authoritative DB.
#[allow(clippy::too_many_arguments)]
fn assert_recovered_state(
    db_path: &Path,
    round: usize,
    lead_id: &str,
    expected_mission_ids: &HashSet<String>,
    expected_event_ids: &HashSet<String>,
    expected_completed: u64,
    expected_failed: u64,
    expected_rejected: u64,
    context: &str,
) {
    assert_sqlite_integrity(db_path);

    let recovered_store = SuperAgentStore::at(db_path);
    let recovered_missions = recovered_store
        .list_missions(true)
        .expect("list missions after recovery");
    let recovered_mission_ids: HashSet<String> =
        recovered_missions.iter().map(|m| m.id.clone()).collect();

    assert_eq!(
        &recovered_mission_ids, expected_mission_ids,
        "round {round} ({context}): committed missions must match 100% with zero loss and zero ghost rows"
    );
    assert!(
        !recovered_mission_ids.contains(&format!("ghost_mission_r{round}")),
        "round {round} ({context}): uncommitted ghost mission must NOT survive recovery"
    );

    let recovered_event_ids = query_all_timeline_ids(db_path);
    assert!(
        recovered_event_ids.len() >= expected_event_ids.len(),
        "round {round} ({context}): global_timeline row count {} < expected {}",
        recovered_event_ids.len(),
        expected_event_ids.len()
    );
    for expected_id in expected_event_ids {
        assert!(
            recovered_event_ids.contains(expected_id),
            "round {round} ({context}): committed timeline event {expected_id} lost across WAL crash recovery"
        );
    }

    let profile = recovered_store
        .get_assistant_profile(lead_id)
        .expect("read recovered assistant profile")
        .expect("assistant profile must exist after recovery");
    assert_eq!(
        profile.total_completed, expected_completed,
        "round {round} ({context}): total_completed drift detected"
    );
    assert_eq!(
        profile.total_failed, expected_failed,
        "round {round} ({context}): total_failed drift detected"
    );
    assert_eq!(
        profile.total_rejected, expected_rejected,
        "round {round} ({context}): total_rejected drift detected"
    );
}

#[tokio::test]
async fn wal_survives_10_consecutive_kill_and_reopen_cycles_with_zero_loss_and_exact_profile_counts()
{
    let dir = TempDir::new().expect("create temp dir");
    let db_path = dir.path().join("flint_super_agent.db");
    let chief_root = dir.path().join("memory").join("chief");
    let wal_path = dir.path().join("flint_super_agent.db-wal");

    let mut expected_mission_ids: HashSet<String> = HashSet::new();
    let mut expected_event_ids: HashSet<String> = HashSet::new();
    let mut expected_completed: u64 = 0;
    let mut expected_failed: u64 = 0;
    let mut expected_rejected: u64 = 0;

    let lead_id = "chaos-lead-alpha";

    for round in 0..CHAOS_KILL_ROUNDS {
        // 1. Open a fresh independent store / coordinator instance (simulating daemon startup).
        let store = SuperAgentStore::at(&db_path);
        let secrets = Arc::new(InMemorySecretStore::new());
        let memory = ChiefMemoryBridge::new(store.clone(), &chief_root, secrets);
        let coord = SuperAgentCoordinator::new(
            store.clone(),
            memory.clone(),
            Arc::new(LedgerOnlyMergeExecutor),
        );

        // Ensure schema is initialized before spawning concurrent handles.
        let _cfg = store.get_chief_config().expect("init chief config");

        // Hold an active WAL read snapshot on a separate connection during writes so
        // SQLite cannot auto-checkpoint/truncate the WAL while the round's writes occur.
        let mut pinned_reader =
            Connection::open(&db_path).expect("open pinned WAL reader connection");
        let pinned_tx = pinned_reader
            .transaction_with_behavior(TransactionBehavior::Deferred)
            .expect("begin pinned WAL read snapshot");
        let _snapshot_count: i64 = pinned_tx
            .query_row("SELECT COUNT(*) FROM missions", [], |r| r.get(0))
            .expect("pin WAL read mark");

        // 2. Dispatch a real mission + worker lifecycle (dispatch -> claim -> begin -> handoff -> resolve)
        //    alternating between Approved, Rejected, and Failed outcomes to exercise all profile counters.
        let dispatched = coord
            .dispatch_mission(DispatchMissionRequest {
                lead_assistant_id: lead_id.into(),
                title: format!("Chaos WAL Round {round} Mission"),
                summary: Some(format!("Durability verification payload for round {round}")),
                template_ids: vec!["researcher".into()],
                ..Default::default()
            })
            .expect("dispatch readonly mission");
        let mission_id = dispatched.mission.id.clone();
        let worker_id = dispatched.workers[0].id.clone();
        expected_mission_ids.insert(mission_id.clone());

        let claimed = coord
            .claim_runnable_workers()
            .expect("claim runnable worker");
        assert!(
            claimed.iter().any(|(w, _)| w.id == worker_id),
            "round {round}: dispatched worker must be claimable"
        );
        assert!(
            coord.begin_worker(&worker_id).expect("begin worker"),
            "round {round}: begin_worker must transition worker to Running"
        );

        match round % 3 {
            0 => {
                // Approved readonly deliverable -> increments total_completed by 1.
                let approval = coord
                    .record_worker_handoff(
                        WorkerHandoff {
                            worker_id: worker_id.clone(),
                            summary: format!("Round {round} research complete"),
                            ..Default::default()
                        },
                        None,
                    )
                    .await
                    .expect("record succeeded handoff");
                assert_eq!(approval.status, ApprovalStatus::Pending);
                coord
                    .runtime_finished(&worker_id)
                    .expect("mark runtime finished");
                let batch = coord
                    .resolve_approvals(
                        &[approval.id.clone()],
                        ApprovalDecision::Approve,
                        Some("chaos approved"),
                    )
                    .await
                    .expect("approve readonly deliverable");
                assert_eq!(batch.approved_count, 1);
                expected_completed += 1;
            }
            1 => {
                // Rejected deliverable -> increments total_rejected by 1.
                let approval = coord
                    .record_worker_handoff(
                        WorkerHandoff {
                            worker_id: worker_id.clone(),
                            summary: format!("Round {round} draft rejected in chaos"),
                            ..Default::default()
                        },
                        None,
                    )
                    .await
                    .expect("record handoff before rejection");
                coord
                    .runtime_finished(&worker_id)
                    .expect("mark runtime finished");
                let batch = coord
                    .resolve_approvals(
                        &[approval.id.clone()],
                        ApprovalDecision::Reject,
                        Some("chaos rejected"),
                    )
                    .await
                    .expect("reject deliverable");
                assert_eq!(batch.rejected_count, 1);
                expected_rejected += 1;
            }
            _ => {
                // Failed handoff -> directly applies Failed outcome to profile (increments total_failed by 1).
                let failed_handoff = WorkerHandoff {
                    worker_id: worker_id.clone(),
                    mission_id: mission_id.clone(),
                    lead_assistant_id: lead_id.into(),
                    engine: "Standard".into(),
                    outcome: Some(HandoffOutcome::Failed),
                    summary: format!("Round {round} simulated worker crash"),
                    pitfalls: vec![format!("chaos-pitfall-round-{round}")],
                    ..Default::default()
                };
                coord
                    .settle_worker_exit(
                        &worker_id,
                        WorkerRunStatus::Failed,
                        format!("Round {round} simulated worker crash"),
                    )
                    .expect("settle failed worker exit");
                memory
                    .apply_handoff_to_profile(&failed_handoff)
                    .expect("apply failed handoff to profile");
                expected_failed += 1;
            }
        }

        // 3. Concurrent multi-connection burst: 4 independent SuperAgentStore handles
        //    writing structured timeline events and profile increments simultaneously
        //    against the shared SQLite WAL file. Each thread gets its own Markdown
        //    mirror root so we stress SQLite WAL concurrency without colliding on the
        //    shared `timeline.md` / `profile.md` temp-file rename path (`write_text_atomic`).
        let barrier = Arc::new(Barrier::new(WRITER_THREADS_PER_ROUND));
        let mut handles = Vec::with_capacity(WRITER_THREADS_PER_ROUND);
        for tid in 0..WRITER_THREADS_PER_ROUND {
            let db_p = db_path.clone();
            let thread_mirror_root = dir
                .path()
                .join("memory")
                .join(format!("thread-r{round}-t{tid}"));
            let b = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                let local_store = SuperAgentStore::at(&db_p);
                let local_mem = ChiefMemoryBridge::new(
                    local_store,
                    &thread_mirror_root,
                    Arc::new(InMemorySecretStore::new()),
                );
                b.wait();
                let mut written_ids = Vec::with_capacity(EVENTS_PER_THREAD_PER_ROUND);
                for seq in 0..EVENTS_PER_THREAD_PER_ROUND {
                    let entry = local_mem
                        .record_structured_event(
                            lead_id,
                            DigestCategory::Decision,
                            &format!("Chaos R{round} T{tid} E{seq}"),
                            &format!(
                                "Concurrent WAL burst payload round={round} thread={tid} seq={seq}"
                            ),
                            vec![format!("round-{round}"), format!("thread-{tid}")],
                            None,
                        )
                        .expect("record concurrent structured event");
                    written_ids.push(entry.id);

                    // Every 4th event also applies a concurrent handoff profile increment.
                    if seq % 4 == 0 {
                        local_mem
                            .apply_handoff_to_profile(&WorkerHandoff {
                                worker_id: format!("wrk_r{round}_t{tid}_s{seq}"),
                                mission_id: format!("msn_r{round}_t{tid}"),
                                lead_assistant_id: lead_id.into(),
                                engine: "Standard".into(),
                                outcome: Some(HandoffOutcome::Succeeded),
                                summary: "concurrent increment".into(),
                                ..Default::default()
                            })
                            .expect("concurrent profile increment");
                    }
                }
                written_ids
            }));
        }

        for h in handles {
            let ids = h.join().expect("concurrent WAL writer thread panicked");
            for id in ids {
                expected_event_ids.insert(id);
            }
            // Each thread performed EVENTS_PER_THREAD_PER_ROUND / 4 = 3 succeeded increments.
            expected_completed += (EVENTS_PER_THREAD_PER_ROUND / 4) as u64;
        }

        // 4. Simulate genuine power-loss / SIGKILL while SQLite STILL holds an active
        //    pinned reader & an open uncommitted write transaction (so SQLite cannot
        //    auto-checkpoint and unlink `-wal` on close):
        //    - Open a live `BEGIN IMMEDIATE` uncommitted ghost transaction and keep it
        //      alive across the disk snapshot so any dirty uncommitted frames are
        //      captured right alongside the committed WAL frames!
        //    - Hard-assert `-wal` exists and is non-empty (NEVER silently skip).
        //    - Snapshot the physical `.db` + `.db-wal` into an isolated crash-recovery
        //      directory (omitting `-shm` so SQLite is forced to rebuild the WAL index
        //      from scratch on cold reopen, exactly like a real crash recovery).
        //    - Append torn partial-frame garbage bytes to the snapshot `.db-wal` to
        //      verify SQLite's WAL checksum discards the torn tail + uncommitted ghost
        //      frames while preserving 100% of previously committed frames.
        let mut uncommitted_conn =
            Connection::open(&db_path).expect("open uncommitted tx connection");
        let uncommitted_tx = uncommitted_conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .expect("begin uncommitted tx");
        uncommitted_tx
            .execute(
                "INSERT INTO missions (id, lead_assistant_id, title, summary, kind, status, created_at, updated_at)
                 VALUES (?1, ?2, 'uncommitted-ghost', 'must-not-survive', 'solo', 'running', '2026-12-17T00:00:00Z', '2026-12-17T00:00:00Z')",
                rusqlite::params![format!("ghost_mission_r{round}"), lead_id],
            )
            .expect("insert uncommitted ghost row");

        // Hard-assert WAL is physically present and carries uncheckpointed frames.
        assert!(
            wal_path.exists(),
            "round {round}: WAL file must exist under pinned snapshot before crash snapshot"
        );
        let wal_len_before_crash = fs::metadata(&wal_path)
            .expect("stat live WAL file")
            .len();
        assert!(
            wal_len_before_crash > 32,
            "round {round}: WAL file must contain committed frames (>32B header), got {wal_len_before_crash}B"
        );

        // Capture a true SIGKILL disk snapshot while pinned_tx & uncommitted_tx are STILL open.
        let crash_dir = TempDir::new().expect("create isolated crash snapshot dir");
        let crash_db_path = crash_dir.path().join("flint_super_agent.db");
        let crash_wal_path = crash_dir.path().join("flint_super_agent.db-wal");
        fs::copy(&db_path, &crash_db_path).expect("snapshot main .db file");
        fs::copy(&wal_path, &crash_wal_path).expect("snapshot live .db-wal file");
        assert!(
            crash_wal_path.exists(),
            "round {round}: crash snapshot MUST include .db-wal"
        );

        // Always inject a torn WAL frame on the crash snapshot:
        // - Even rounds: append a torn sub-page partial frame (bad length & checksum)
        // - Odd rounds: append a full 4120-byte corrupted frame (24B WAL header + 4096B page)
        //   plus 17 trailing partial bytes simulating mid-page power loss.
        {
            let mut wal_file = OpenOptions::new()
                .append(true)
                .open(&crash_wal_path)
                .expect("open crash snapshot WAL for torn frame injection");
            if round % 2 == 0 {
                wal_file
                    .write_all(&[0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x13, 0x37, 0x42, 0xFF])
                    .expect("append torn partial WAL tail");
            } else {
                let mut bogus_frame = vec![0xA5u8; 24 + 4096 + 17];
                // Non-zero bogus page number & salt/checksum mismatch.
                bogus_frame[0..4].copy_from_slice(&999_999u32.to_be_bytes());
                bogus_frame[4..8].copy_from_slice(&0u32.to_be_bytes()); // uncommitted frame marker
                wal_file
                    .write_all(&bogus_frame)
                    .expect("append torn full+partial WAL frame");
            }
            wal_file.sync_all().expect("sync torn crash snapshot WAL");
        }

        // 5a. Cold-reopen the torn crash snapshot via a brand-new SuperAgentStore while
        //     original handles haven't even checkpointed yet: verifies true WAL recovery!
        assert_recovered_state(
            &crash_db_path,
            round,
            lead_id,
            &expected_mission_ids,
            &expected_event_ids,
            expected_completed,
            expected_failed,
            expected_rejected,
            "torn-wal-crash-snapshot",
        );

        // 5b. Now drop all live handles (aborting the uncommitted ghost tx) and verify
        //     the primary DB also survives clean/abrupt reopen across all 10 chained rounds.
        drop(uncommitted_tx);
        drop(uncommitted_conn);
        drop(coord);
        drop(memory);
        drop(store);
        drop(pinned_tx);
        drop(pinned_reader);

        assert_recovered_state(
            &db_path,
            round,
            lead_id,
            &expected_mission_ids,
            &expected_event_ids,
            expected_completed,
            expected_failed,
            expected_rejected,
            "primary-db-reopen",
        );
    }

    // Final full verification after all 10 kill-recovery rounds.
    let expected_total_events =
        CHAOS_KILL_ROUNDS * WRITER_THREADS_PER_ROUND * EVENTS_PER_THREAD_PER_ROUND;
    assert_eq!(expected_event_ids.len(), expected_total_events);
    assert_eq!(expected_mission_ids.len(), CHAOS_KILL_ROUNDS);
}

#[test]
fn startup_reconciliation_recovers_in_flight_workers_after_simulated_daemon_kill() {
    let dir = TempDir::new().expect("create temp dir");
    let db_path = dir.path().join("flint_super_agent.db");
    let chief_root = dir.path().join("memory").join("chief");

    let mut running_worker_ids = Vec::new();
    {
        let store = SuperAgentStore::at(&db_path);
        let memory = ChiefMemoryBridge::new(
            store.clone(),
            &chief_root,
            Arc::new(InMemorySecretStore::new()),
        );
        let coord =
            SuperAgentCoordinator::new(store.clone(), memory, Arc::new(LedgerOnlyMergeExecutor));

        for i in 0..6 {
            let res = coord
                .dispatch_mission(DispatchMissionRequest {
                    lead_assistant_id: format!("lead-{i}"),
                    title: format!("In-flight mission {i}"),
                    template_ids: vec!["researcher".into()],
                    ..Default::default()
                })
                .expect("dispatch mission");
            let wid = res.workers[0].id.clone();
            let claimed = coord.claim_runnable_workers().expect("claim worker");
            assert!(claimed.iter().any(|(w, _)| w.id == wid));
            assert!(coord.begin_worker(&wid).expect("begin worker"));
            running_worker_ids.push(wid);
        }
        // Simulate process death by mutating execution_epoch in SQLite to a dead prior daemon epoch,
        // just like a brand new daemon process booting with a fresh EXECUTION_EPOCH UUID.
        let conn = Connection::open(&db_path).expect("open db to stamp old epoch");
        conn.execute(
            "UPDATE worker_runs SET execution_epoch = 'dead-daemon-epoch-0000'",
            [],
        )
        .expect("stamp dead daemon epoch");
    }

    assert_sqlite_integrity(&db_path);

    let store = SuperAgentStore::at(&db_path);
    let memory = ChiefMemoryBridge::new(
        store.clone(),
        &chief_root,
        Arc::new(InMemorySecretStore::new()),
    );
    let coord =
        SuperAgentCoordinator::new(store.clone(), memory, Arc::new(LedgerOnlyMergeExecutor));

    let interrupted = coord
        .reconcile_on_startup()
        .expect("reconcile_on_startup after crash");
    assert_eq!(
        interrupted.len(),
        running_worker_ids.len(),
        "every previously live worker from dead daemon epoch must be reconciled to Interrupted"
    );
    for wid in &running_worker_ids {
        let rec = store
            .get_worker(wid)
            .expect("get reconciled worker")
            .expect("worker must still exist");
        assert_eq!(
            rec.status,
            WorkerRunStatus::Interrupted,
            "worker {wid} must be marked Interrupted after daemon kill"
        );
    }

    // Running reconcile_on_startup a second time must be idempotent (0 newly interrupted).
    let second = coord
        .reconcile_on_startup()
        .expect("second reconcile_on_startup");
    assert!(
        second.is_empty(),
        "reconcile_on_startup must be idempotent on repeated boot"
    );
    assert_sqlite_integrity(&db_path);
}
