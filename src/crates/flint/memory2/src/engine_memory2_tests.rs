//! End-to-end read-path regressions. All paths, including the vector service,
//! are private fixtures. Never open the host profile or contact a cloud endpoint.

use super::*;
use crate::markdown_store::{render_fact_line, watch_body};
use crate::types::{MemoryMatchKind, MEMORY_INDEX_FILE_NAME};
use rusqlite::{params, Connection};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;

fn fact(id: &str, text: &str, tier: MemoryDurability) -> MemoryEntry {
    MemoryEntry {
        id: id.into(),
        scope: MemoryScope::Global,
        title: id.into(),
        text: text.into(),
        durability: tier,
        pinned: false,
        tags: vec![],
        source: None,
        created_at: "2026-01-01T00:00:00Z".into(),
        updated_at: "2026-01-01T00:00:00Z".into(),
        superseded_by: None,
        superseded_at: None,
    }
}

fn put(path: &Path, entries: &[MemoryEntry], pad_to: usize) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut bytes = entries
        .iter()
        .map(render_fact_line)
        .collect::<Vec<_>>()
        .join("\n")
        .into_bytes();
    bytes.push(b'\n');
    bytes.resize(pad_to.max(bytes.len()), b' ');
    write_text_atomic(path, std::str::from_utf8(&bytes).unwrap()).unwrap();
}

fn engine(roots: &MemoryRoots) -> MemoryEngine {
    MemoryEngine::open_with_secrets(roots.clone(), Arc::new(InMemorySecretStore::new())).unwrap()
}

fn query(text: &str) -> MemorySearchRequest {
    MemorySearchRequest {
        query: text.into(),
        limit: Some(1),
        ..Default::default()
    }
}

#[tokio::test]
async fn cold_summary_and_search_share_400kib_then_hot_reads_zero_bodies() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::new(dir.path().join("global"));
    let main = roots.global_root.join(MEMORY_INDEX_FILE_NAME);
    let topic = roots.global_root.join("topics/optics.md");
    let rules = (0..500)
        .map(|n| {
            fact(
                &format!("rule{n}"),
                "mirror alignment",
                MemoryDurability::Evergreen,
            )
        })
        .collect::<Vec<_>>();
    put(&main, &rules, 400 * 1024);
    put(
        &topic,
        &[fact("c1", "lens register", MemoryDurability::Episodic)],
        0,
    );
    assert_eq!(fs::metadata(&main).unwrap().len(), 400 * 1024);
    let (a, b) = (watch_body(&main), watch_body(&topic));
    let counts = || (a.load(Ordering::Relaxed), b.load(Ordering::Relaxed));

    let prompt =
        build_memory2_prompt_context_for_roots(roots.clone(), Some("lens register"), 800, false)
            .await
            .unwrap()
            .unwrap();
    assert!(prompt.contains("501 entries") && prompt.contains("lens register"));
    assert_eq!(
        counts(),
        (1, 1),
        "one actual read of each file for the entire cold startup"
    );
    assert!(!roots.index_db.exists());

    // Fresh engine and distinct session views must reuse the shared global files.
    for n in 0..4 {
        let view = roots
            .clone()
            .with_session(dir.path().join(format!("session-{n}")));
        let e = engine(&view);
        assert_eq!(
            e.search(query("lens")).await.unwrap().hits[0].entry.id,
            "c1"
        );
        assert_eq!(e.list(Default::default()).await.unwrap().entries.len(), 501);
        assert!(e.summary(800).await.unwrap().contains("501 entries"));
        assert_eq!(
            MemoryReadSnapshot::load(&view)
                .unwrap()
                .search_keyword(query("lens"))
                .unwrap()
                .hits[0]
                .entry
                .id,
            "c1"
        );
    }
    assert_eq!(
        counts(),
        (1, 1),
        "unchanged hot queries reread zero bytes of Markdown"
    );

    let e = engine(&roots);
    assert_eq!(e.reindex().await.unwrap(), 501);
    assert_eq!(counts(), (1, 1));
    let writer = Connection::open(&roots.index_db).unwrap();
    writer
        .execute_batch(
            "CREATE TRIGGER reject_unchanged BEFORE INSERT ON entries
        WHEN NEW.file_path='MEMORY.md' BEGIN SELECT RAISE(ABORT,'untouched file revisited'); END",
        )
        .unwrap();
    put(
        &topic,
        &[fact("c2", "prism reference", MemoryDurability::Episodic)],
        0,
    );
    assert!(
        e.search(query("lens")).await.unwrap().hits.is_empty(),
        "stale on-disk FTS cannot win"
    );
    assert_eq!(
        e.search(query("prism")).await.unwrap().hits[0].entry.id,
        "c2"
    );
    refresh_index(&e.inner).unwrap();
    assert_eq!(counts(), (1, 2), "only the changed topic was read");
    assert!(SqliteIndex::read_only(&roots.index_db)
        .unwrap()
        .unwrap()
        .entry("c1")
        .unwrap()
        .is_none());
    fs::remove_file(&topic).unwrap();
    refresh_index(&e.inner).unwrap();
    assert_eq!(counts(), (1, 2));
    assert!(e.search(query("prism")).await.unwrap().hits.is_empty());
    assert_eq!(
        writer
            .query_row("SELECT count(*) FROM entries", [], |r| r.get::<_, u64>(0))
            .unwrap(),
        500
    );
}

#[tokio::test]
async fn read_only_search_finishes_inside_a_live_write_transaction_even_after_external_edit() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::sandbox(dir.path());
    let e = engine(&roots);
    let row = e
        .remember(MemoryRememberRequest {
            scope: Some(MemoryScope::Global),
            text: "canonical transit ledger".into(),
            ..Default::default()
        })
        .await
        .unwrap();
    let writer = Connection::open(&roots.index_db).unwrap();
    writer
        .execute_batch("BEGIN IMMEDIATE; UPDATE entries SET text='uncommitted';")
        .unwrap();
    // Use the actual MCP request (track_access=true), including a cold engine open.
    let lookup = |term: &'static str| {
        let roots = roots.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(2), async {
                let e = engine(&roots);
                crate::handle_tool_call(
                    &e,
                    crate::TOOL_MEMORY_SEARCH,
                    &serde_json::json!({"query":term}),
                )
                .await
                .unwrap()
            })
            .await
            .expect("lookup waited for the writer")
        }
    };
    assert_eq!(lookup("canonical").await["hits"][0]["entry"]["id"], row.id);
    let path = roots.global_root.join(MEMORY_INDEX_FILE_NAME);
    let mut edited = row.clone();
    edited.text = "fresh azimuth reference".into();
    edited.title = "bearing".into();
    put(&path, &[edited], 0);
    assert_eq!(lookup("azimuth").await["hits"][0]["entry"]["id"], row.id);
    assert!(lookup("canonical").await["hits"]
        .as_array()
        .unwrap()
        .is_empty());
    assert_eq!(
        writer
            .query_row("SELECT count(*) FROM entry_access", [], |r| r
                .get::<_, u64>(0))
            .unwrap(),
        0
    );
    writer.execute_batch("ROLLBACK").unwrap();
    refresh_index(&e.inner).unwrap();
    assert_eq!(
        writer
            .query_row(
                "SELECT access_count FROM entry_access WHERE entry_id=?",
                [&row.id],
                |r| r.get::<_, u64>(0)
            )
            .unwrap(),
        2
    );
}

#[tokio::test]
async fn search_does_not_contend_on_engine_writer_mutex_or_process_write_lock() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::sandbox(dir.path());
    let e = engine(&roots);
    let row = e
        .remember(MemoryRememberRequest {
            scope: Some(MemoryScope::Global),
            text: "parallel reader lane verification".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // Hold BOTH the process-wide async write lock (`MEMORY_WRITE_LOCK`, guarding
    // remember/consolidate/rollback) AND the engine's internal SQLite writer Mutex
    // (`inner.writer`, guarding reindex/refresh_index/backfill) concurrently, then
    // prove `engine.search(...)` finishes immediately without contending on either.
    let _process_write_guard = MEMORY_WRITE_LOCK.lock().await;
    let inner = Arc::clone(&e.inner);
    let (locked_tx, locked_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let holder = std::thread::spawn(move || {
        let _writer_slot = inner.writer.lock().unwrap_or_else(|err| err.into_inner());
        let _ = locked_tx.send(());
        let _ = release_rx.blocking_recv();
    });
    locked_rx.await.unwrap();

    let response = tokio::time::timeout(
        Duration::from_secs(2),
        e.search(MemorySearchRequest {
            query: "parallel reader lane".into(),
            track_access: Some(true),
            ..Default::default()
        }),
    )
    .await
    .expect("search blocked on MEMORY_WRITE_LOCK or inner.writer mutex")
    .expect("search failed while process write lock and writer slot were held");
    assert_eq!(response.hits.len(), 1);
    assert_eq!(response.hits[0].entry.id, row.id);

    let _ = release_tx.send(());
    holder.join().unwrap();
    drop(_process_write_guard);
}

#[tokio::test]
async fn rule_and_current_topic_lanes_survive_a_crowded_keyword_pool() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::sandbox(dir.path());
    let mut entries = (1..450)
        .map(|n| {
            fact(
                &format!("fresh-{n:03}"),
                "pi sample",
                MemoryDurability::Episodic,
            )
        })
        .collect::<Vec<_>>();
    let mut old = fact("rule450", "pi sample", MemoryDurability::Episodic);
    old.tags.push("rule".into());
    old.updated_at = "2010-01-01T00:00:00Z".into();
    entries.push(old);
    put(&roots.global_root.join(MEMORY_INDEX_FILE_NAME), &entries, 0);
    let mut project = fact(
        "project-note",
        "mirror protocol",
        MemoryDurability::Episodic,
    );
    project.scope = MemoryScope::Project;
    put(
        &roots
            .project_root
            .as_ref()
            .unwrap()
            .join("topics/lunar-drift.md"),
        &[project],
        0,
    );
    let e = engine(&roots);
    // Two-character LIKE query: 449 newer equal lexical scores, only one active rule.
    assert_eq!(
        e.search(query("pi")).await.unwrap().hits[0].entry.id,
        "rule450"
    );
    assert_eq!(
        e.search(query("lunar drift")).await.unwrap().hits[0]
            .entry
            .id,
        "project-note"
    );
    assert!(e
        .search(MemorySearchRequest {
            scope: Some(MemoryScope::Global),
            ..query("lunar drift")
        })
        .await
        .unwrap()
        .hits
        .is_empty());
    assert!(e.search(query("unrelated")).await.unwrap().hits.is_empty());
}

// A loopback OpenAI-compatible provider with two orthogonal vectors. Capture
// every input to distinguish a query embedding from a hidden document backfill.
type VectorRule = Arc<dyn Fn(&str) -> [f32; 2] + Send + Sync>;

struct Gateway {
    address: SocketAddr,
    calls: Arc<Mutex<Vec<String>>>,
    stop: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Gateway {
    fn start() -> Self {
        Self::with_rule(Arc::new(|text: &str| {
            if text == "spectral" || text.starts_with("Never turn") {
                [1., 0.]
            } else {
                [0., 1.]
            }
        }))
    }

    fn with_rule(rule: VectorRule) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let calls = Arc::new(Mutex::new(Vec::new()));
        let (done, seen) = (stop.clone(), calls.clone());
        let worker = std::thread::spawn(move || {
            for socket in listener.incoming() {
                let mut socket = socket.unwrap();
                if done.load(Ordering::Acquire) {
                    break;
                }
                socket
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut input = BufReader::new(&socket);
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    assert_ne!(input.read_line(&mut line).unwrap(), 0);
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(n) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = n.trim().parse().unwrap();
                    }
                }
                let mut bytes = vec![0; length];
                input.read_exact(&mut bytes).unwrap();
                let payload: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                let mut data = vec![];
                for text in payload["input"].as_array().unwrap() {
                    let text = text.as_str().unwrap();
                    seen.lock().unwrap().push(text.to_owned());
                    let v = rule(text);
                    data.push(serde_json::json!({"embedding":v}));
                }
                let body = serde_json::json!({"data":data}).to_string();
                write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",body.len(),body).unwrap();
            }
        });
        Self {
            address,
            calls,
            stop,
            worker: Some(worker),
        }
    }

    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }
}

impl Drop for Gateway {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect(self.address);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[tokio::test]
async fn exact_semantic_recalls_450th_old_rule_every_time_without_query_backfill() {
    let dir = TempDir::new().unwrap();
    let gateway = Gateway::start();
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let mut entries = (1..450)
        .map(|n| {
            fact(
                &format!("noise{n:03}"),
                "Routine gauge reading",
                MemoryDurability::Evergreen,
            )
        })
        .collect::<Vec<_>>();
    let mut old = fact(
        "old450",
        "Never turn the calibration ring by hand.",
        MemoryDurability::Evergreen,
    );
    old.updated_at = "2010-01-01T00:00:00Z".into();
    let path = roots.global_root.join(MEMORY_INDEX_FILE_NAME);
    entries.push(old);
    put(&path, &entries, 0);

    let e = engine(&roots);
    e.set_cloud_embedding_config(CloudEmbeddingConfigWrite {
        enabled: true,
        endpoint: format!("http://{}/v1", gateway.address),
        model: "fixture-model".into(),
        api_key: None,
    })
    .await
    .unwrap();
    assert!(e.search(query("spectral")).await.unwrap().hits.is_empty());
    assert_eq!(gateway.take(), ["spectral"]);
    assert!(
        !roots.index_db.exists(),
        "cold search never initializes the writer"
    );
    assert_eq!(e.reindex().await.unwrap(), 450);
    assert_eq!(
        gateway.take().len(),
        450,
        "explicit backfill drains all batches"
    );
    e.reindex().await.unwrap();
    assert!(gateway.take().is_empty(), "valid vectors survive repair");
    let writer = Connection::open(&roots.index_db).unwrap();
    assert_eq!(
        writer
            .query_row(
                "SELECT id FROM entries ORDER BY updated_at DESC LIMIT 1 OFFSET 449",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "old450"
    );
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();
    for _ in 0..10 {
        let result = e.search(query("spectral")).await.unwrap();
        assert_eq!(result.hits.len(), 1, "{result:?}");
        assert_eq!(result.hits[0].entry.id, "old450");
        assert_eq!(result.hits[0].matched_by, MemoryMatchKind::Semantic);
    }
    assert_eq!(gateway.take(), vec!["spectral"; 10]);
    // Same id but unindexed new text: neither the old vector nor the read-time
    // embedding of the new body is allowed, even during a foreign write.
    entries.last_mut().unwrap().text = "Updated observation".into();
    put(&path, &entries, 0);
    assert!(e.search(query("spectral")).await.unwrap().hits.is_empty());
    assert_eq!(gateway.take(), ["spectral"]);
    writer.execute_batch("ROLLBACK").unwrap();
}

#[tokio::test]
async fn exact_vectors_honor_root_history_tier_model_hash_and_dimensions() {
    let temp = TempDir::new().unwrap();
    let roots = MemoryRoots::sandbox(temp.path());
    let other = roots
        .clone()
        .with_project(temp.path().join("other/memory"), temp.path().join("other"));
    let foreign_file = other.project_root.as_ref().unwrap().join("MEMORY.md");
    let mut foreign = fact("foreign", "neighbour", MemoryDurability::Evergreen);
    foreign.scope = MemoryScope::Project;
    put(&foreign_file, &[foreign], 0);
    let global = roots.global_root.join(MEMORY_INDEX_FILE_NAME);
    let mut rows = vec![];
    for id in [
        "valid",
        "retired",
        "wrong-hash",
        "wrong-shape",
        "other-model",
        "wrong-tier",
    ] {
        let mut e = fact(id, "calibration", MemoryDurability::Evergreen);
        if id == "wrong-tier" {
            e.durability = MemoryDurability::Episodic;
        }
        if id == "retired" {
            e.superseded_by = Some("valid".into());
        }
        rows.push(e);
    }
    put(&global, &rows, 0);
    refresh_index(&engine(&roots).inner).unwrap();
    refresh_index(&engine(&other).inner).unwrap();
    let db = Connection::open(&roots.index_db).unwrap();
    db.execute(
        "INSERT INTO meta(key,value) VALUES('embedding_fingerprint','current')",
        [],
    )
    .unwrap();
    let bytes = crate::sqlite_index::encode_vector(&[1., 0.]);
    db.execute(
        "INSERT INTO embeddings(entry_id,model,content_hash,dimensions,vector,updated_at)
        SELECT id,case when id='other-model' then 'else' else 'm' end,
        case when id='wrong-hash' then 'stale' else content_hash end,2,?,'t' FROM entries",
        [&bytes],
    )
    .unwrap();
    db.execute(
        "UPDATE embeddings SET vector=x'0000803f01' WHERE entry_id='wrong-shape'",
        [],
    )
    .unwrap();

    let run = |history, fp: &str| {
        let view = MemoryReadSnapshot::load(&roots).unwrap();
        view.rank(
            MemorySearchRequest {
                query: "orthogonal".into(),
                include_superseded: Some(history),
                durability: Some(MemoryDurability::Evergreen),
                limit: Some(20),
                ..Default::default()
            },
            Some(QueryVector {
                model: "m".into(),
                fingerprint: fp.into(),
                vector: vec![1., 0.],
            }),
            true,
        )
        .unwrap()
        .hits
        .into_iter()
        .map(|h| h.entry.id)
        .collect::<HashSet<_>>()
    };
    assert_eq!(run(false, "current"), HashSet::from(["valid".into()]));
    assert_eq!(
        run(true, "current"),
        HashSet::from(["retired".into(), "valid".into()])
    );
    assert!(run(false, "previous-endpoint").is_empty());
    // Force the stale-index path; a changed, now-inactive id must not acquire
    // its previous semantic rank from the still committed on-disk vectors.
    rows[0].superseded_by = Some("replacement".into());
    put(&global, &rows, 0);
    assert!(run(false, "current").is_empty());
}

#[test]
fn episodic_topic_routing_respects_explicit_topics_tags_and_journal_fallback() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let store = MarkdownStore::new(roots.clone());
    let mut req = MemoryRememberRequest {
        text: "calibration observation".into(),
        durability: Some(MemoryDurability::Episodic),
        tags: vec!["auto-digest".into(), "optics".into()],
        ..Default::default()
    };
    let tagged = store.remember(&req).unwrap();
    req.topic = Some("launch notes".into());
    let explicit = store.remember(&req).unwrap();
    req.tags.clear();
    req.topic = None;
    let fallback = store.remember(&req).unwrap();
    assert!(!roots.global_root.join(MEMORY_INDEX_FILE_NAME).exists());
    let scan = store.scan_all().unwrap();
    assert_eq!(
        scan.find(&tagged.id).unwrap().relative_path,
        "topics/optics.md"
    );
    assert_eq!(
        scan.find(&explicit.id).unwrap().relative_path,
        "topics/launch-notes.md"
    );
    assert_eq!(
        scan.find(&fallback.id).unwrap().relative_path,
        format!("topics/episodic-{}.md", &fallback.created_at[..7])
    );
}

#[tokio::test]
async fn v2_index_is_read_without_migration_then_adopted_by_a_writer() {
    let dir = TempDir::new().unwrap();
    let roots = MemoryRoots::sandbox(dir.path());
    let row = fact(
        "legacy",
        "historical bench procedure",
        MemoryDurability::Evergreen,
    );
    put(
        &roots.global_root.join(MEMORY_INDEX_FILE_NAME),
        std::slice::from_ref(&row),
        0,
    );
    let old = Connection::open(&roots.index_db).unwrap();
    old.execute_batch("CREATE TABLE entries (id TEXT PRIMARY KEY,scope TEXT,scope_key TEXT,title TEXT,text TEXT,durability TEXT,
        pinned INTEGER, tags TEXT,source TEXT,created_at TEXT,updated_at TEXT,superseded_by TEXT,superseded_at TEXT,
        content_hash TEXT,indexed_at TEXT);").unwrap();
    for (id, key) in [
        ("legacy", scope_key(&roots.global_root)),
        ("other-project", "foreign-root".into()),
    ] {
        old.execute(
            "INSERT INTO entries (id,scope,scope_key,content_hash) VALUES(?,'global',?,'old')",
            params![id, key],
        )
        .unwrap();
    }
    let has_manifest = || {
        old.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='indexed_files')",
            [],
            |r| r.get::<_, bool>(0),
        )
        .unwrap()
    };
    let e = engine(&roots);
    assert_eq!(
        e.search(query("bench")).await.unwrap().hits[0].entry.id,
        "legacy"
    );
    assert!(!has_manifest());
    refresh_index(&e.inner).unwrap();
    assert!(has_manifest());
    // A still-running v2 host rebuilds entries without publishing v3 file
    // ownership. Equal Markdown stamps cannot authorize an incomplete index.
    old.execute("DELETE FROM entries WHERE id='legacy'", [])
        .unwrap();
    old.execute(
        "INSERT INTO entries(id,scope,scope_key,content_hash) VALUES('legacy','global',?,'old')",
        [scope_key(&roots.global_root)],
    )
    .unwrap();
    assert_eq!(
        e.search(query("bench")).await.unwrap().hits[0].entry.id,
        "legacy"
    );
    refresh_index(&e.inner).unwrap();
    assert_eq!(
        old.query_row("SELECT file_path FROM entries WHERE id='legacy'", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "MEMORY.md"
    );
    assert_eq!(
        old.query_row(
            "SELECT count(*) FROM entries WHERE scope_key='foreign-root'",
            [],
            |r| r.get::<_, usize>(0)
        )
        .unwrap(),
        1
    );
}

/// Hard regression for the embedding-absence compensation: a library of fully
/// indexed old memories must not suppress a freshly written, not-yet-embedded
/// entry that the query matches lexically. The new entry must stay in the Top 3.
#[tokio::test]
async fn fresh_unindexed_entry_still_ranks_in_top3_over_indexed_entries() {
    let dir = TempDir::new().unwrap();
    let gateway = Gateway::with_rule(Arc::new(|text: &str| {
        // The query and every old hybrid entry share one direction; noise is
        // orthogonal. The fresh entry is never embedded at all.
        if text.contains("quasar") {
            [1., 0.]
        } else {
            [0., 1.]
        }
    }));
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let mut entries = (1..=450)
        .map(|n| {
            fact(
                &format!("noise{n:03}"),
                "Routine gauge reading",
                MemoryDurability::Evergreen,
            )
        })
        .collect::<Vec<_>>();
    for n in 1..=3 {
        let mut old = fact(
            &format!("old-hybrid{n}"),
            &format!("Never turn the quasar calibration ring by hand {n}"),
            MemoryDurability::Evergreen,
        );
        old.updated_at = "2010-01-01T00:00:00Z".into();
        entries.push(old);
    }
    put(&roots.global_root.join(MEMORY_INDEX_FILE_NAME), &entries, 0);
    let e = engine(&roots);
    e.set_cloud_embedding_config(CloudEmbeddingConfigWrite {
        enabled: true,
        endpoint: format!("http://{}/v1", gateway.address),
        model: "fixture-model".into(),
        api_key: None,
    })
    .await
    .unwrap();
    e.reindex().await.unwrap();
    assert_eq!(gateway.take().len(), 453, "all old entries are indexed");

    // The freshly written entry has no vector: it was captured after the last
    // backfill and the prompt embedding never ran for it.
    let mut fresh = fact(
        "fresh",
        "spectral 精简定案 quasar",
        MemoryDurability::Evergreen,
    );
    fresh.updated_at = "2026-12-18T00:00:00Z".into();
    entries.push(fresh);
    put(&roots.global_root.join(MEMORY_INDEX_FILE_NAME), &entries, 0);

    let request = MemorySearchRequest {
        query: "quasar".into(),
        limit: Some(5),
        ..Default::default()
    };
    let hits = e.search(request).await.unwrap().hits;
    let ids = hits
        .iter()
        .map(|hit| hit.entry.id.as_str())
        .collect::<Vec<_>>();
    assert!(
        ids.iter().take(3).any(|id| *id == "fresh"),
        "the fresh unindexed entry must stay in the Top 3, got {ids:?}"
    );
}

/// `memory_remember` indexes the new entry immediately: one bounded prompt
/// embedding lands in the vector store right after the write, so a search
/// moments later can rank it semantically without an explicit reindex.
#[tokio::test]
async fn remember_promptly_indexes_the_new_entry() {
    let dir = TempDir::new().unwrap();
    let gateway = Gateway::start();
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let e = engine(&roots);
    e.set_cloud_embedding_config(CloudEmbeddingConfigWrite {
        enabled: true,
        endpoint: format!("http://{}/v1", gateway.address),
        model: "fixture-model".into(),
        api_key: None,
    })
    .await
    .unwrap();

    let remembered = e
        .remember(MemoryRememberRequest {
            text: "Never turn the calibration ring by hand.".into(),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();

    // The detached prompt embedding runs concurrently. Wait for the vector row
    // in the index database instead of churning shared snapshot caches with
    // repeated searches, then verify semantic retrievability exactly once.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let stored: i64 = Connection::open(&roots.index_db)
            .unwrap()
            .query_row("SELECT count(*) FROM embeddings", [], |r| r.get(0))
            .unwrap();
        if stored > 0 {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the remembered entry was never promptly embedded"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let hits = e.search(query("spectral")).await.unwrap().hits;
    assert_eq!(hits[0].entry.id, remembered.id);
    assert_eq!(hits[0].matched_by, MemoryMatchKind::Semantic);
    assert!(
        gateway
            .take()
            .iter()
            .any(|text| text == "Never turn the calibration ring by hand."),
        "the prompt embedding must embed the remembered text itself"
    );
}

#[tokio::test]
async fn backfill_orders_newest_first_and_respects_budget() {
    let dir = TempDir::new().unwrap();
    let gateway = Gateway::start();
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let mut entries = Vec::new();
    for (id, ts, body) in [
        ("mem_0_oldest", "2026-01-01T00:00:00Z", "oldest body"),
        ("mem_z_middle", "2026-06-01T00:00:00Z", "middle body"),
        ("mem_a_tie", "2026-12-23T12:00:00Z", "tie body a"),
        ("mem_b_tie", "2026-12-23T12:00:00Z", "tie body b"),
        ("mem_c_tie", "2026-12-23T12:00:00Z", "tie body c"),
    ] {
        let mut entry = fact(id, body, MemoryDurability::Evergreen);
        entry.created_at = ts.into();
        entry.updated_at = ts.into();
        entries.push(entry);
    }
    put(&roots.global_root.join(MEMORY_INDEX_FILE_NAME), &entries, 0);

    // Explicitly set batch_size = 1 so every single entry crosses a real SQL
    // composite keyset boundary `(updated_at < ? OR (updated_at = ? AND id < ?))`.
    fs::create_dir_all(roots.config_file.parent().unwrap()).unwrap();
    write_text_atomic(
        &roots.config_file,
        &serde_json::json!({
            "cloud_embedding": {
                "enabled": true,
                "endpoint": format!("http://{}/v1", gateway.address),
                "model": "fixture-model",
                "batch_size": 1,
                "timeout_ms": 5000
            }
        })
        .to_string(),
    )
    .unwrap();
    let e = engine(&roots);

    // Bounded backfill of 2 entries with batch_size=1 must traverse
    // `mem_c_tie` -> `mem_b_tie` across two separate SQL keyset pages.
    let embedded = e
        .backfill_scope_for_maintenance(MemoryScope::Global, 2)
        .await
        .unwrap();
    assert_eq!(embedded, 2);
    assert_eq!(gateway.take(), vec!["tie body c", "tie body b"]);

    // Next bounded pass finishes `mem_a_tie` -> `mem_z_middle` -> `mem_0_oldest`
    // in strict `(updated_at DESC, id DESC)` order across three SQL keyset pages.
    let embedded = e
        .backfill_scope_for_maintenance(MemoryScope::Global, 10)
        .await
        .unwrap();
    assert_eq!(embedded, 3);
    assert_eq!(
        gateway.take(),
        vec!["tie body a", "middle body", "oldest body"]
    );

    // Subsequent pass is a zero-HTTP no-op.
    let embedded = e
        .backfill_scope_for_maintenance(MemoryScope::Global, 10)
        .await
        .unwrap();
    assert_eq!(embedded, 0);
    assert!(gateway.take().is_empty());
}

#[tokio::test]
async fn update_entry_promptly_reembeds_changed_text() {
    let dir = TempDir::new().unwrap();
    let gateway = Gateway::start();
    let roots = MemoryRoots::new(dir.path().join("memory"));
    let e = engine(&roots);
    e.set_cloud_embedding_config(CloudEmbeddingConfigWrite {
        enabled: true,
        endpoint: format!("http://{}/v1", gateway.address),
        model: "fixture-model".into(),
        api_key: None,
    })
    .await
    .unwrap();

    let created = e
        .remember(MemoryRememberRequest {
            text: "Routine placeholder note.".into(),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();
    // Wait for initial embedding to land so update genuinely replaces a stale vector.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let count: i64 = Connection::open(&roots.index_db)
            .unwrap()
            .query_row("SELECT count(*) FROM embeddings WHERE entry_id=?", [&created.id], |r| r.get(0))
            .unwrap();
        if count > 0 {
            break;
        }
        assert!(std::time::Instant::now() < deadline);
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let _ = gateway.take();

    // Update text to match the gateway's [1, 0] semantic direction.
    e.update_entry(
        &created.id,
        MemoryEntryPatch {
            text: Some("Never turn the calibration ring by hand.".into()),
            ..Default::default()
        },
    )
    .await
    .unwrap();

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let matched: i64 = Connection::open(&roots.index_db)
            .unwrap()
            .query_row(
                "SELECT count(*) FROM embeddings m JOIN entries e ON e.id=m.entry_id AND e.content_hash=m.content_hash WHERE e.id=?",
                [&created.id],
                |r| r.get(0),
            )
            .unwrap();
        if matched > 0 && gateway.calls.lock().unwrap().iter().any(|t| t == "Never turn the calibration ring by hand.") {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "updated entry was never promptly re-embedded"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let hits = e.search(query("spectral")).await.unwrap().hits;
    assert_eq!(hits[0].entry.id, created.id);
    assert_eq!(hits[0].matched_by, MemoryMatchKind::Semantic);
}
