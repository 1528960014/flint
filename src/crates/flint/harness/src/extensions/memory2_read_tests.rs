//! Exercise the automatic injection boundary, not just a SQL filter.
use super::*;
use flint_memory2::{MarkdownStore, MemoryRememberRequest, MEMORY_INDEX_FILE_NAME};
use std::{collections::BTreeMap, path::Path};

async fn note(ext: &Memory2Extension, session: &str, index: u64, query: &str) -> String {
    let mut turn = BeforeTurnInput {
        session_id: session.into(),
        turn_id: format!("turn-{index}"),
        turn_index: index,
        user_text: query.into(),
        prepended_notes: Vec::new(),
        abort_reason: None,
    };
    ext.before_turn(&mut turn).await;
    turn.prepended_notes.join("\n")
}

fn tree(root: &Path) -> BTreeMap<PathBuf, (Option<std::time::SystemTime>, Vec<u8>)> {
    let mut files = BTreeMap::new();
    for e in std::fs::read_dir(root).unwrap() {
        let path = e.unwrap().path();
        let meta = path.metadata().unwrap();
        if meta.is_dir() {
            files.extend(tree(&path));
        }
        let data = if meta.is_file() {
            std::fs::read(&path).unwrap()
        } else {
            Vec::new()
        };
        files.insert(path, (meta.modified().ok(), data));
    }
    files
}

#[tokio::test]
async fn superseded_pinned_rule_never_enters_standard_or_research_notes() {
    let temp = tempfile::tempdir().unwrap();
    let roots = MemoryRoots::sandbox(temp.path());
    let store = MarkdownStore::new(roots.clone());
    let row = store
        .remember(&MemoryRememberRequest {
            text: "Transit policy requires copper keys.".into(),
            pinned: true,
            ..Default::default()
        })
        .unwrap();
    // Seed the real persistent FTS with the old pinned rule; bypass it for the replacement.
    MemoryEngine::open(roots.clone())
        .unwrap()
        .reindex()
        .await
        .unwrap();
    let main = roots.global_root.join(MEMORY_INDEX_FILE_NAME);
    let before_replace = std::fs::read(&main).unwrap();
    let cfg = Memory2ExtensionConfig {
        sandbox: Some(roots.clone()),
        prompt_budget_chars: 800,
        ..Default::default()
    };
    let standard = Memory2Extension::new(cfg.clone());
    let research = Memory2Extension::search_only(cfg);
    for ext in [&standard, &research] {
        assert!(note(ext, "live", 0, "transit policy")
            .await
            .contains("copper keys"));
    }
    let replacement = store
        .remember(&MemoryRememberRequest {
            text: "Transit policy requires ceramic keys.".into(),
            supersedes: Some(row.id.clone()),
            topic: Some("security".into()),
            ..Default::default()
        })
        .unwrap();

    // Reproduce interruption after the replacement was appended to another
    // file but before the backlink landed. The explicit forward link suffices.
    std::fs::write(&main, before_replace).unwrap();
    let before_reads = tree(temp.path());
    for ext in [&standard, &research] {
        let delta = note(ext, "live", 1, "transit policy").await;
        assert!(
            delta.contains("ceramic keys") && !delta.contains("copper keys"),
            "{delta}"
        );
        let first = note(ext, "fresh", 0, "copper keys").await;
        assert!(
            first.contains("ceramic keys") && !first.contains("copper keys"),
            "{first}"
        );
    }
    let history = MemoryReadSnapshot::load(&roots)
        .unwrap()
        .search_keyword(MemorySearchRequest {
            query: "copper".into(),
            include_superseded: Some(true),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        history.hits[0].entry.superseded_by.as_deref(),
        Some(replacement.id.as_str())
    );
    // Check bytes around Research alone; ordinary read-only WAL connections are
    // allowed to manage SQLite shared-memory read marks, Research never opens one.
    let research_before = tree(temp.path());
    assert!(note(&research, "fresh2", 0, "transit")
        .await
        .contains("ceramic keys"));
    assert_eq!(tree(temp.path()), research_before);
    assert_eq!(std::fs::read(&main).unwrap(), before_reads[&main].1);
}

#[test]
fn research_tool_cold_and_hot_perform_no_file_writes() {
    let temp = tempfile::tempdir().unwrap();
    let roots = MemoryRoots::sandbox(temp.path());
    let store = MarkdownStore::new(roots.clone());
    store
        .remember(&MemoryRememberRequest {
            text: "radiometer notes are archived weekly".into(),
            ..Default::default()
        })
        .unwrap();
    // A corrupt index and an enabled embedding config must both be irrelevant to Research.
    std::fs::write(&roots.index_db, b"not SQLite; must not be repaired").unwrap();
    std::fs::write(
        &roots.config_file,
        br#"{"cloud_embedding":{"enabled":true,"endpoint":"http://127.0.0.1:1","model":"unused"}}"#,
    )
    .unwrap();
    let before = tree(temp.path());
    #[cfg(target_os = "linux")]
    fn written_bytes() -> u64 {
        std::fs::read_to_string("/proc/thread-self/io")
            .unwrap()
            .lines()
            .find_map(|line| line.strip_prefix("wchar: "))
            .unwrap()
            .parse()
            .unwrap()
    }
    #[cfg(target_os = "linux")]
    let initial = written_bytes();
    for _ in 0..4 {
        let resp = ReadOnlyQuery {
            query: "radiometer".into(),
            scope: None,
            limit: Some(1),
            include_superseded: None,
            durability: None,
        }
        .search(roots.clone(), flint_memory2::MemoryAccessPolicy::Unrestricted)
        .unwrap();
        assert_eq!(resp.hits.len(), 1);
        assert!(resp.embedding_model.is_none());
    }
    // An unrelated project root is inaccessible (not a directory). Explicit
    // global lookup must still work without opening or enumerating that root.
    let isolated = roots
        .clone()
        .with_project(&roots.index_db, roots.project_workspace.as_ref().unwrap());
    let scoped = ReadOnlyQuery {
        query: "radiometer".into(),
        scope: Some(MemoryScope::Global),
        limit: None,
        include_superseded: None,
        durability: None,
    }
    .search(isolated, flint_memory2::MemoryAccessPolicy::Unrestricted)
    .unwrap();
    assert_eq!(scoped.hits.len(), 1);
    #[cfg(target_os = "linux")]
    assert_eq!(
        written_bytes() - initial,
        0,
        "even temporary file writes count"
    );
    assert_eq!(tree(temp.path()), before);
    assert!(!roots.credential_dir.exists());
}
