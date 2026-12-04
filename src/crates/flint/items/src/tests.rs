use super::*;
use std::sync::{Arc, Barrier};

fn store() -> (tempfile::TempDir, ItemStore) {
    let dir = tempfile::tempdir().unwrap();
    let store = ItemStore::at(dir.path().join("items.db"));
    (dir, store)
}

fn item(store: &ItemStore) -> ItemDetail {
    store
        .create(
            CreateItem {
                title: "Ship the feature".into(),
                done_means: "Contract tests pass".into(),
                session_id: Some("parent-session".into()),
                ..Default::default()
            },
            "owner",
        )
        .unwrap()
}

#[test]
fn edits_are_atomic_and_closed_items_leave_default_list() {
    let (_dir, store) = store();
    let created = item(&store);
    let key = ItemKey::Number(created.item.number);
    let changed = store
        .update(
            &key,
            UpdateItem {
                expected_version: Some(1),
                status: Some(ItemStatus::Waiting),
                waiting_note: Some("CI".into()),
                ..Default::default()
            },
            "agent",
        )
        .unwrap();
    assert_eq!(changed.item.version, 2);
    let conflict = store
        .update(
            &key,
            UpdateItem {
                expected_version: Some(1),
                title: Some("Stale title".into()),
                comment: Some("Must not be committed".into()),
                ..Default::default()
            },
            "owner",
        )
        .unwrap_err();
    assert!(conflict.to_string().contains("version_conflict"));
    let retrieved = store.get(&ItemKey::Id(created.item.id)).unwrap();
    assert_eq!(retrieved.item.title, "Ship the feature");
    assert_eq!(retrieved.item.waiting_note.as_deref(), Some("CI"));
    assert_eq!(retrieved.events.len(), 2);
    let closed = store
        .close(
            &key,
            CloseItem {
                expected_version: Some(2),
                status: ItemStatus::Done,
                reason: None,
            },
            "owner",
        )
        .unwrap();
    assert_eq!(closed.item.status, ItemStatus::Done);
    assert!(closed.item.waiting_note.is_none());
    assert!(store.list(false).unwrap().is_empty());
    assert_eq!(store.list(true).unwrap()[0].number, 1);

    let key = ItemKey::Number(item(&store).item.number);
    let cancelled = store
        .close(
            &key,
            CloseItem {
                expected_version: Some(1),
                status: ItemStatus::Cancelled,
                reason: None, // Desktop callers may omit the optional note.
            },
            "owner",
        )
        .unwrap();
    assert_eq!(cancelled.item.status, ItemStatus::Cancelled);
    assert_eq!(cancelled.item.version, 2);
    assert!(store.list(false).unwrap().is_empty());
}

#[test]
fn owner_answer_clears_selected_question_and_wakes_owning_session() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    store
        .update(
            &key,
            UpdateItem {
                status: Some(ItemStatus::NeedsYou),
                questions: Some(vec![ItemQuestion {
                    id: "q1".into(),
                    prompt: "Which branch?".into(),
                    options: Vec::new(),
                    ..Default::default()
                }]),
                ..Default::default()
            },
            "agent",
        )
        .unwrap();
    store
        .comment(&key, "agent", "Waiting for the owner", None, None, &[])
        .unwrap();
    assert_eq!(store.get(&key).unwrap().item.status, ItemStatus::NeedsYou);
    let comment = store
        .comment(&key, "owner", "m8", Some("q1"), None, &[])
        .unwrap();
    let answered = store.get(&key).unwrap();
    assert_eq!(answered.item.status, ItemStatus::InProgress);
    assert!(answered.item.questions.is_empty());
    let wakeup = &answered.events[answered.events.len() - 2];
    assert_eq!(wakeup.kind, "answered");
    assert_eq!(wakeup.seq + 1, comment.seq);
    assert_eq!(wakeup.body, "m8");
    assert_eq!(
        wakeup.metadata.as_ref().unwrap()["sessionId"],
        "parent-session"
    );
    assert_eq!(wakeup.metadata.as_ref().unwrap()["questionId"], "q1");
}

#[test]
fn wal_allows_snapshot_reads_and_serializes_competing_writers() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    let conn = store.connect().unwrap();
    let mode: String = conn
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .unwrap();
    assert_eq!(mode, "wal");
    conn.execute_batch("BEGIN IMMEDIATE; UPDATE items SET title = 'uncommitted'")
        .unwrap();
    assert_eq!(store.get(&key).unwrap().item.title, "Ship the feature");
    let gate = Arc::new(Barrier::new(3));
    let writers: Vec<_> = ["one", "two"]
        .into_iter()
        .map(|title| {
            let (store, key, gate) = (store.clone(), key.clone(), Arc::clone(&gate));
            std::thread::spawn(move || {
                gate.wait();
                store.update(
                    &key,
                    UpdateItem {
                        expected_version: Some(1),
                        title: Some(title.into()),
                        ..Default::default()
                    },
                    "owner",
                )
            })
        })
        .collect();
    gate.wait();
    conn.execute_batch("ROLLBACK").unwrap();
    let results: Vec<_> = writers
        .into_iter()
        .map(|writer| writer.join().unwrap())
        .collect();
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(results
        .iter()
        .filter_map(|result| result.as_ref().err())
        .all(|e| e.to_string().contains("version_conflict")));
    assert_eq!(store.get(&key).unwrap().item.version, 2);
}

#[test]
fn links_and_event_cursor_preserve_commit_order() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    let cursor = store.event_cursor().unwrap();
    for target in ["second.example", "first.example"] {
        store
            .link(
                &key,
                "agent",
                AddItemLink {
                    kind: LinkKind::Url,
                    target: target.into(),
                    label: None,
                    status: None,
                },
            )
            .unwrap();
    }
    let record = store.get(&key).unwrap();
    assert_eq!(
        record
            .item
            .links
            .iter()
            .map(|link| link.target.as_str())
            .collect::<Vec<_>>(),
        ["second.example", "first.example"]
    );
    assert_eq!(
        record
            .events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(
        store
            .events_after(cursor)
            .unwrap()
            .into_iter()
            .map(|(_, event)| event.body)
            .collect::<Vec<_>>(),
        ["second.example", "first.example"]
    );
}

#[test]
fn worker_terminal_report_updates_link_and_notifies_owner_in_commit_order() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    let cursor = store.event_cursor().unwrap();
    store
        .link(
            &key,
            "worker",
            AddItemLink {
                kind: LinkKind::Worker,
                target: "worker-1".into(),
                label: Some("Review".into()),
                status: Some("starting".into()),
            },
        )
        .unwrap();
    store
        .record_worker(
            &key,
            "worker-1",
            "completed",
            "Review passed",
            &serde_json::json!({
                "workerId": "worker-1", "sessionId": "parent-session", "status": "completed",
            }),
        )
        .unwrap();
    let record = store.get(&key).unwrap();
    assert_eq!(record.item.links.len(), 1);
    assert_eq!(record.item.links[0].label.as_deref(), Some("Review"));
    assert_eq!(record.item.links[0].status.as_deref(), Some("completed"));
    let changes = store.events_after(cursor).unwrap();
    assert_eq!(changes[0].1.kind, "linked");
    let report = &changes[1].1;
    assert_eq!(report.kind, "worker_update");
    assert_eq!(report.body, "Review passed");
    assert_eq!(
        report.metadata.as_ref().unwrap()["sessionId"],
        "parent-session"
    );
}

#[cfg(feature = "workspace-watch")]
#[tokio::test]
async fn watcher_delivers_commits_from_an_independent_connection() {
    let (_dir, store) = store();
    let existing = item(&store);
    let mut watch = store.watch().unwrap();
    watch.changed().await; // Initial rescan, before the independent writer commits.
    let cursor = watch.cursor();
    assert!(store.events_after(cursor).unwrap().is_empty());
    let writer = ItemStore::at(store.path().to_path_buf());
    writer
        .comment(
            &ItemKey::Id(existing.item.id),
            "owner",
            "Visible across processes",
            None,
            None,
            &[],
        )
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            watch.changed().await;
            if let Some((_, event)) = store.events_after(cursor).unwrap().pop() {
                assert_eq!(event.body, "Visible across processes");
                break;
            }
        }
    })
    .await
    .unwrap();
}

#[test]
fn upgrades_a_populated_v1_database_and_retains_legacy_sql_shape() {
    let (_dir, store) = store();
    let v1 = Connection::open(store.path()).unwrap();
    v1.execute_batch(MIGRATE_V1).unwrap();
    v1.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA user_version = 1;
        INSERT INTO items (id, number, title, done_means, status, created_at, updated_at)
             VALUES ('legacy', 1, 'Old item', '', 'planned', 'then', 'then');
        INSERT INTO item_events (id, item_id, seq, kind, author, body, metadata_json, created_at)
             VALUES ('event-1', 'legacy', 1, 'comment', 'owner', 'Old comment', NULL, 'then');
    ",
    )
    .unwrap();
    let key = ItemKey::Number(1);
    let record = store.get(&key).unwrap();
    assert_eq!(record.item.title, "Old item");
    assert_eq!(record.item.last_event_id, None);
    assert_eq!(record.events[0].body, "Old comment");
    assert_eq!(record.events[0].metadata, None);
    let schema: i64 = v1
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(schema, 3);
    let comment = store
        .comment(&key, "owner", "New comment", None, Some("request-1"), &[])
        .unwrap();
    assert_eq!(comment.seq, 2);
    let last: String = v1
        .query_row(
            "SELECT last_event_id FROM items WHERE id = 'legacy'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(last, comment.id);
    assert!(v1.execute("INSERT INTO item_events (id, item_id, seq, kind, author, body, created_at, request_id) VALUES ('duplicate','legacy',3,'comment','owner','duplicate','now','request-1')", []).is_err());
    v1.execute("INSERT INTO item_events (id, item_id, seq, kind, author, body, created_at) VALUES ('old-client','legacy',3,'comment','owner','Still works','now')", []).unwrap();
    assert_eq!(store.get(&key).unwrap().events[2].body, "Still works");
}

#[test]
fn concurrent_comment_retries_commit_one_event_with_attachment_metadata() {
    let (_dir, store) = store();
    let created = item(&store);
    assert_eq!(
        created.item.last_event_id.as_deref(),
        Some(created.events[0].id.as_str())
    );
    let key = ItemKey::Number(created.item.number);
    let image = CommentImage {
        path: "/host/screenshot.png".into(),
        name: "screenshot.png".into(),
        bytes: 24,
        mime: "image/png".into(),
    };
    let cursor = store.event_cursor().unwrap();
    let barrier = Barrier::new(2);
    let (posted, retry) = std::thread::scope(|scope| {
        let post = || {
            barrier.wait();
            store
                .comment(
                    &key,
                    "owner",
                    "Evidence",
                    None,
                    Some("client-1"),
                    std::slice::from_ref(&image),
                )
                .unwrap()
        };
        let writer = scope.spawn(post);
        (post(), writer.join().unwrap())
    });
    assert_eq!(posted.id, retry.id);
    assert_eq!(store.events_after(cursor).unwrap().len(), 1);
    let record = store.get(&key).unwrap();
    assert_eq!(record.item.version, created.item.version + 1);
    assert_eq!(
        record.item.last_event_id.as_deref(),
        Some(posted.id.as_str())
    );
    let meta = posted.metadata.unwrap();
    assert_eq!(meta["sessionId"], "parent-session");
    assert_eq!(meta["number"], created.item.number);
    assert_eq!(meta["questionId"], Value::Null);
    assert_eq!(meta["requestId"], "client-1");
    assert_eq!(meta["images"], serde_json::json!([image]));
    let another = item(&store);
    let independent = store
        .comment(
            &ItemKey::Number(another.item.number),
            "owner",
            "Another item",
            None,
            Some("client-1"),
            &[],
        )
        .unwrap();
    assert_ne!(independent.id, retry.id);
}

#[test]
fn cursor_pages_use_item_sequence_and_bound_the_window() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    let other = ItemKey::Number(item(&store).item.number);
    store
        .comment(&other, "owner", "Not for this item", None, None, &[])
        .unwrap();
    for _ in 0..101 {
        store
            .comment(&key, "owner", "Progress", None, None, &[])
            .unwrap();
    }
    let first = store.events_page(&key, None, None).unwrap();
    assert_eq!(
        first
            .events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        (1..=50).collect::<Vec<_>>()
    );
    assert_eq!(first.next_cursor, Some(50));
    let next = store
        .events_page(&key, first.next_cursor, Some(50))
        .unwrap();
    assert_eq!(next.events.first().unwrap().seq, 51);
    assert_eq!(next.next_cursor, Some(100));
    let last = store.events_page(&key, next.next_cursor, None).unwrap();
    assert_eq!(
        last.events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        [101, 102]
    );
    assert_eq!(last.next_cursor, None);
    assert!(store
        .events_page(&key, Some(102), None)
        .unwrap()
        .events
        .is_empty());
    assert_eq!(
        store
            .events_page(&key, None, Some(u32::MAX))
            .unwrap()
            .next_cursor,
        Some(100)
    );
    let newest = store.newest_events_page(&key, None, None).unwrap();
    assert_eq!(newest.events.first().unwrap().seq, 53);
    assert_eq!(newest.events.last().unwrap().seq, 102);
    assert_eq!(newest.next_cursor, Some(53));
    let earlier = store
        .newest_events_page(&key, newest.next_cursor, None)
        .unwrap();
    assert_eq!(earlier.events.first().unwrap().seq, 3);
    assert_eq!(earlier.events.last().unwrap().seq, 52);
    let oldest = store
        .newest_events_page(&key, earlier.next_cursor, None)
        .unwrap();
    assert_eq!(
        oldest
            .events
            .iter()
            .map(|event| event.seq)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(oldest.next_cursor, None);
}

#[test]
fn item_mail_fences_text_and_contextualizes_status_and_images() {
    let (_dir, store) = store();
    let key = ItemKey::Number(item(&store).item.number);
    let image = CommentImage {
        path: "/host/screen.png".into(),
        name: "screen.png".into(),
        bytes: 3,
        mime: "image/png".into(),
    };
    let reply = store
        .comment(&key, "owner", "Report:\n```\nquoted", None, None, &[image])
        .unwrap();
    let changed = store
        .update(
            &key,
            UpdateItem {
                status: Some(ItemStatus::Waiting),
                ..Default::default()
            },
            "agent",
        )
        .unwrap();
    let mail = item_mail_text(&changed.item, &changed.events[1..]);
    assert!(mail.contains(&format!(
        "comment [owner] (event e{})\n````\nReport:\n```\nquoted\n````",
        reply.seq
    )));
    assert!(mail.contains("- \"/host/screen.png\""));
    assert!(mail.contains("status_changed [agent] (event e3): planned → waiting"));
    assert!(mail.contains("Review the blocker before resuming work."));
    assert!(mail.ends_with("Check item state before acting; newer events may supersede this mail."));
}

#[test]
fn migrates_v2_database_to_v3_and_roundtrips_actor_origin_snooze_and_mail_state() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("legacy_v2.db");
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(MIGRATE_V1).unwrap();
        conn.execute_batch(MIGRATE_V2).unwrap();
        conn.execute(
            "INSERT INTO items (id, number, version, title, description, done_means, status,
                 workspace_path, session_id, questions_json, created_at, updated_at, last_event_id)
             VALUES ('legacy-1', 1, 1, 'Legacy V2 item', 'desc', 'done', 'planned',
                 '/repo', 'sess-1', '[]', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'evt-1')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO item_events (id, item_id, seq, kind, author, body, metadata_json, created_at)
             VALUES ('evt-1', 'legacy-1', 1, 'created', 'owner', 'Legacy V2 item', '{}', '2026-01-01T00:00:00Z')",
            [],
        )
        .unwrap();
    }

    let store = ItemStore::at(db_path);
    let legacy = store.get(&ItemKey::Id("legacy-1".into())).unwrap();
    assert_eq!(legacy.item.title, "Legacy V2 item");
    assert_eq!(legacy.item.last_event_id.as_deref(), Some("evt-1"));
    assert!(legacy.item.snoozed_until.is_none());

    let updated = store
        .update(
            &ItemKey::Id("legacy-1".into()),
            UpdateItem {
                status: Some(ItemStatus::Waiting),
                owner: Some(serde_json::json!({"kind": "agent", "sessionId": "sess-2"})),
                snoozed_until: Some("2026-12-01T00:00:00Z".into()),
                mail_state: Some("delivered".into()),
                ..Default::default()
            },
            ItemActor::agent(Some("sess-2")),
        )
        .unwrap();
    assert_eq!(
        updated.item.snoozed_until.as_deref(),
        Some("2026-12-01T00:00:00Z")
    );
    assert_eq!(updated.item.mail_state.as_deref(), Some("delivered"));
    assert!(updated.item.waiting_at.is_some());
    assert!(updated.item.others_last_event_id.is_some());
    assert_eq!(
        updated.events.last().unwrap().actor.as_ref().unwrap()["sessionId"],
        "sess-2"
    );

    let linked = store
        .link(
            &ItemKey::Id("legacy-1".into()),
            "agent",
            AddItemLink {
                kind: LinkKind::Automation,
                target: "auto-42".into(),
                label: Some("CI Watcher".into()),
                status: Some("active".into()),
            },
        )
        .unwrap();
    assert_eq!(linked.item.links.last().unwrap().kind, LinkKind::Automation);
}

#[test]
fn workspace_scoped_store_isolates_lists_reads_and_writes() {
    let root = tempfile::tempdir().unwrap();
    let workspace_a = root.path().join("a");
    let workspace_b = root.path().join("b");
    std::fs::create_dir_all(&workspace_a).unwrap();
    std::fs::create_dir_all(&workspace_b).unwrap();
    let workspace_a = dunce::canonicalize(workspace_a).unwrap();
    let workspace_b = dunce::canonicalize(workspace_b).unwrap();
    let db = root.path().join("items.db");

    let store_a = ItemStore::at(db.clone()).for_workspace(workspace_a.clone());
    let store_b = ItemStore::at(db.clone()).for_workspace(workspace_b.clone());

    let in_b = store_b
        .create(
            CreateItem {
                title: "B item".into(),
                done_means: "B done".into(),
                workspace_path: Some(workspace_b.to_string_lossy().into_owned()),
                ..Default::default()
            },
            "owner",
        )
        .unwrap();
    let in_a = store_a
        .create(
            CreateItem {
                title: "A item".into(),
                done_means: "A done".into(),
                workspace_path: Some(workspace_b.to_string_lossy().into_owned()),
                ..Default::default()
            },
            "owner",
        )
        .unwrap();

    assert_eq!(
        in_a.item.workspace_path.as_deref(),
        Some(workspace_a.to_string_lossy().as_ref())
    );
    assert_eq!(store_a.list(true).unwrap().len(), 1);
    assert_eq!(store_b.list(true).unwrap().len(), 1);
    assert_eq!(store_a.list(true).unwrap()[0].id, in_a.item.id);
    assert_eq!(store_b.list(true).unwrap()[0].id, in_b.item.id);

    let b_key = ItemKey::Number(in_b.item.number);
    let a_key = ItemKey::Number(in_a.item.number);
    assert!(store_a.get(&b_key).is_err());
    assert!(store_b.get(&a_key).is_err());
    assert!(store_a.get(&a_key).is_ok());

    let move_outside = store_a.update(
        &a_key,
        UpdateItem {
            workspace_path: Some(workspace_b.to_string_lossy().into_owned()),
            ..Default::default()
        },
        "owner",
    );
    assert!(move_outside.is_err());

    let unscoped = ItemStore::at(db);
    assert_eq!(unscoped.list(true).unwrap().len(), 2);
}
