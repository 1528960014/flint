//! Behaviour tests for Flint Memory 2.0.
//!
//! Tests exercise the public engine surface and the Markdown/index contracts.
//! Snapshot tests skip when the `git` CLI is unavailable; baseline creation uses
//! libgit2 and still runs, but diff/rollback need the CLI.

use std::collections::HashMap;
use std::sync::Arc;

use serde_json::json;
use tempfile::TempDir;

use super::consolidation;
use super::embedding::{self, HashEmbeddingProvider};
use super::engine::{InMemorySecretStore, MemoryEngine};
use super::hybrid_search::{fuse, HybridOptions, SemanticCandidate};
use super::markdown_store::MarkdownStore;
use super::snapshot::SnapshotRepo;
use super::sqlite_index::{KeywordHit, SqliteIndex};
use super::types::{
    MemoryDurability, MemoryEntry, MemoryEntryPatch, MemoryRememberRequest, MemoryRoots,
    MemoryScope, MemorySearchRequest,
};

fn roots_in(dir: &TempDir) -> MemoryRoots {
    MemoryRoots::new(dir.path().join("memory"))
}

fn project_roots(dir: &TempDir) -> MemoryRoots {
    let workspace = dir.path().join("project");
    std::fs::create_dir_all(&workspace).expect("workspace");
    MemoryRoots::new(dir.path().join("memory"))
        .with_project(workspace.join(".flint").join("memory"), workspace)
}

fn open_engine(roots: MemoryRoots) -> MemoryEngine {
    MemoryEngine::open_with_secrets(roots, Arc::new(InMemorySecretStore::new())).expect("engine")
}

fn remember(text: &str, scope: MemoryScope) -> MemoryRememberRequest {
    MemoryRememberRequest {
        text: text.to_string(),
        title: None,
        scope: Some(scope),
        durability: Some(MemoryDurability::Evergreen),
        tags: Vec::new(),
        pinned: false,
        topic: None,
        source: None,
        supersedes: None,
    }
}

fn entry(id: &str, text: &str) -> MemoryEntry {
    MemoryEntry {
        id: id.to_string(),
        scope: MemoryScope::Global,
        title: id.to_string(),
        text: text.to_string(),
        durability: MemoryDurability::Evergreen,
        pinned: false,
        tags: Vec::new(),
        source: None,
        created_at: "2026-01-01T00:00:00Z".to_string(),
        updated_at: "2026-01-01T00:00:00Z".to_string(),
        superseded_by: None,
        superseded_at: None,
    }
}

#[tokio::test]
async fn remember_list_update_search_forget_round_trip() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));

    let mut request = remember(
        "Deploys use the staging pipeline first.",
        MemoryScope::Global,
    );
    request.title = Some("Deploy order".to_string());
    request.tags = vec!["deploy".to_string()];
    let created = engine.remember(request).await.expect("remember");
    assert_eq!(created.title, "Deploy order");
    assert_eq!(created.tags, vec!["deploy".to_string()]);

    let snapshot = engine.list(Default::default()).await.expect("list");
    assert_eq!(snapshot.entries.len(), 1);
    assert_eq!(snapshot.scopes.len(), 1);
    assert_eq!(snapshot.scopes[0].entry_count, 1);

    let updated = engine
        .update_entry(
            &created.id,
            MemoryEntryPatch {
                title: None,
                text: Some("Deploys always use the staging pipeline first.".to_string()),
                durability: None,
                pinned: Some(true),
            },
        )
        .await
        .expect("update");
    assert!(updated.pinned);
    assert!(updated.text.contains("always"));

    let response = engine
        .search(MemorySearchRequest {
            query: "staging pipeline".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("search");
    assert_eq!(response.hits.len(), 1);
    assert_eq!(response.hits[0].entry.id, created.id);

    assert!(engine.forget(&created.id).await.expect("forget"));
    assert!(!engine.forget(&created.id).await.expect("forget twice"));
    assert!(engine
        .list(Default::default())
        .await
        .expect("list")
        .entries
        .is_empty());
}

#[tokio::test]
async fn supersede_keeps_history_and_hides_replaced_entry() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));

    let old = engine
        .remember(remember(
            "The API base URL is http://localhost:8080.",
            MemoryScope::Global,
        ))
        .await
        .expect("old");
    let mut replacement = remember(
        "The API base URL is https://api.example.com.",
        MemoryScope::Global,
    );
    replacement.supersedes = Some(old.id.clone());
    let new = engine.remember(replacement).await.expect("new");

    let active = engine.list(Default::default()).await.expect("list");
    assert_eq!(active.entries.len(), 1);
    assert_eq!(active.entries[0].id, new.id);

    let history = engine
        .list(super::types::MemoryListOptions {
            include_superseded: Some(true),
            ..Default::default()
        })
        .await
        .expect("history");
    assert_eq!(history.entries.len(), 2);
    let superseded = history
        .entries
        .iter()
        .find(|entry| entry.id == old.id)
        .expect("old entry");
    assert_eq!(superseded.superseded_by.as_deref(), Some(new.id.as_str()));
}

#[tokio::test]
async fn search_matches_cjk_and_short_queries() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));
    engine
        .remember(remember("用户偏好深色主题界面。", MemoryScope::Global))
        .await
        .expect("remember");

    let long = engine
        .search(MemorySearchRequest {
            query: "深色主题".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("long");
    assert_eq!(long.hits.len(), 1);

    let short = engine
        .search(MemorySearchRequest {
            query: "深色".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("short");
    assert_eq!(short.hits.len(), 1);

    let miss = engine
        .search(MemorySearchRequest {
            query: "不存在的内容".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("miss");
    assert!(miss.hits.is_empty());

    // Multi-term query with extra unmatched keywords falls back to scored OR.
    let partial = engine
        .search(MemorySearchRequest {
            query: "深色 不存在的词 偏好".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("partial multi-term");
    assert_eq!(partial.hits.len(), 1);

    // Unspaced natural-language CJK phrase falls back to tokenized CJK bigrams.
    let natural = engine
        .search(MemorySearchRequest {
            query: "请问我的深色界面设置是什么".to_string(),
            ..MemorySearchRequest::default()
        })
        .await
        .expect("natural CJK phrase");
    assert_eq!(natural.hits.len(), 1);
}

#[tokio::test]
async fn assistant_only_roots_default_remember_to_assistant_scope() {
    let dir = TempDir::new().expect("temp dir");
    let roots =
        MemoryRoots::new(dir.path().join("global")).with_assistant(dir.path().join("assistant-ws"));
    let engine = open_engine(roots);
    assert_eq!(engine.default_scope(), MemoryScope::Assistant);

    let saved = engine
        .remember(MemoryRememberRequest {
            text: "Keep assistant private preference isolated.".to_string(),
            ..MemoryRememberRequest::default()
        })
        .await
        .expect("remember");
    assert_eq!(saved.scope, MemoryScope::Assistant);
}

#[tokio::test]
async fn index_embeddings_are_incremental() {
    let dir = TempDir::new().expect("temp dir");
    let roots = roots_in(&dir);
    let store = MarkdownStore::new(roots.clone());
    store.ensure_all_layouts().expect("layout");
    let stored = store
        .remember(&remember("Cache the lockfile hash.", MemoryScope::Global))
        .expect("remember");

    let mut index = SqliteIndex::open(&roots.index_db).expect("index");
    let scan = store.scan_all().expect("scan");
    index.sync(&scan).expect("sync");
    let scope_keys = scan.scope_keys.clone();
    let pending = index
        .need_embeddings("test-model", &scope_keys, 100)
        .expect("pending");
    assert_eq!(pending.len(), 1);

    let provider = HashEmbeddingProvider::new(16);
    let rows = embedding::embed_entries(&provider, &pending)
        .await
        .expect("embed");
    index
        .store_embeddings("test-model", &rows)
        .expect("store vectors");
    assert!(index
        .need_embeddings("test-model", &scope_keys, 100)
        .expect("pending")
        .is_empty());

    store
        .update(
            &stored.id,
            &MemoryEntryPatch {
                title: None,
                text: Some("Cache the lockfile and manifest hashes.".to_string()),
                durability: None,
                pinned: None,
            },
        )
        .expect("update");
    let scan = store.scan_all().expect("scan");
    index.sync(&scan).expect("sync");
    let pending = index
        .need_embeddings("test-model", &scan.scope_keys, 100)
        .expect("pending");
    assert_eq!(pending.len(), 1);
    assert!(pending[0].text.contains("manifest"));
}

#[tokio::test]
async fn index_rows_are_isolated_by_workspace_root() {
    let dir = TempDir::new().expect("temp dir");
    let global = dir.path().join("memory");
    let workspace_a = dir.path().join("workspace-a");
    let workspace_b = dir.path().join("workspace-b");
    let roots_a = MemoryRoots::new(global.clone())
        .with_project(workspace_a.join(".flint").join("memory"), workspace_a);
    let roots_b = MemoryRoots::new(global.clone())
        .with_project(workspace_b.join(".flint").join("memory"), workspace_b);
    let store_a = MarkdownStore::new(roots_a.clone());
    let store_b = MarkdownStore::new(roots_b.clone());
    store_a.ensure_all_layouts().expect("layout a");
    store_b.ensure_all_layouts().expect("layout b");
    let fact_a = store_a
        .remember(&remember("Alpha workspace fact.", MemoryScope::Project))
        .expect("remember a");
    store_b
        .remember(&remember("Beta workspace fact.", MemoryScope::Project))
        .expect("remember b");

    let scan_a = store_a.scan_all().expect("scan a");
    let scan_b = store_b.scan_all().expect("scan b");
    let mut index = SqliteIndex::open(&roots_a.index_db).expect("index");
    index.sync(&scan_a).expect("sync a");
    index.sync(&scan_b).expect("sync b");

    let hits_b = index
        .search_keyword("Alpha", &scan_b.scope_keys, false, None, 10)
        .expect("search b");
    assert!(hits_b.is_empty(), "workspace B must not see workspace A");
    let hits_b_or = index
        .search_keyword("Alpha missing_term", &scan_b.scope_keys, false, None, 10)
        .expect("search b OR fallback");
    assert!(
        hits_b_or.is_empty(),
        "OR fallback must keep workspace B isolated from workspace A"
    );
    let hits_a = index
        .search_keyword("Alpha", &scan_a.scope_keys, false, None, 10)
        .expect("search a");
    assert_eq!(hits_a.len(), 1);
    assert_eq!(hits_a[0].entry.id, fact_a.id);
}

#[test]
fn hybrid_fusion_returns_ranked_diverse_hits() {
    let first = entry("a", "budget report alpha");
    let second = entry("b", "budget report beta");
    let keyword = vec![
        KeywordHit {
            entry: first.clone(),
            score: 3.0,
            rank: 1,
        },
        KeywordHit {
            entry: second.clone(),
            score: 2.0,
            rank: 2,
        },
    ];
    let semantic = vec![
        SemanticCandidate {
            entry: first.clone(),
            similarity: 0.91,
            rank: 1,
        },
        SemanticCandidate {
            entry: second.clone(),
            similarity: 0.72,
            rank: 2,
        },
    ];
    let vectors = HashMap::new();
    let hits = fuse(
        keyword,
        semantic,
        &vectors,
        &HybridOptions {
            limit: 2,
            ..HybridOptions::default()
        },
    );
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].entry.id, first.id);
    assert_ne!(hits[0].entry.id, hits[1].entry.id);
    assert!(hits[0].score >= hits[1].score);
}

#[tokio::test]
async fn forgotten_imported_rule_is_not_resurrected() {
    let dir = TempDir::new().expect("temp dir");
    let roots = project_roots(&dir);
    let workspace = roots.project_workspace.clone().expect("workspace");
    std::fs::write(
        workspace.join("AGENTS.md"),
        "# Agents\n\n- Always run pnpm test before committing.\n",
    )
    .expect("agents");

    let store = MarkdownStore::new(roots.clone());
    store.ensure_all_layouts().expect("layout");
    let imported = store
        .import_external_rules(MemoryScope::Project)
        .expect("import");
    assert_eq!(imported.imported, 1);

    let scan = store.scan(&[MemoryScope::Project]).expect("scan");
    let located = scan
        .entries
        .iter()
        .find(|located| located.entry.text.contains("pnpm test"))
        .expect("imported entry")
        .clone();
    assert!(store.forget(&located.entry.id).expect("forget imported"));

    let again = store
        .import_external_rules(MemoryScope::Project)
        .expect("import again");
    assert_eq!(again.imported, 0);
    assert_eq!(again.skipped, 1);
    let scan = store.scan(&[MemoryScope::Project]).expect("scan");
    assert!(scan
        .entries
        .iter()
        .all(|located| !located.entry.text.contains("pnpm test")));
}

#[tokio::test]
async fn malformed_import_ledger_blocks_import_without_overwriting_it() {
    let dir = TempDir::new().expect("temp dir");
    let roots = project_roots(&dir);
    let workspace = roots.project_workspace.clone().expect("workspace");
    std::fs::write(
        workspace.join("AGENTS.md"),
        "# Agents\n\n- Always run pnpm test before committing.\n",
    )
    .expect("agents");
    let store = MarkdownStore::new(roots.clone());
    store.ensure_all_layouts().expect("layout");
    let project_root = roots.project_root.clone().expect("project root");
    let ledger_path = project_root.join("imports.json");
    let malformed = "{ this is not json";
    std::fs::write(&ledger_path, malformed).expect("malformed ledger");

    let error = store
        .import_external_rules(MemoryScope::Project)
        .expect_err("malformed ledger must not reset");
    assert!(error.to_string().contains("imports.json"));
    assert_eq!(
        std::fs::read_to_string(&ledger_path).expect("ledger retained"),
        malformed
    );
}

#[tokio::test]
async fn consolidation_merges_near_duplicates() {
    let dir = TempDir::new().expect("temp dir");
    let roots = roots_in(&dir);
    let engine = open_engine(roots.clone());
    engine
        .remember(remember(
            "Format Rust code with cargo fmt before pushing.",
            MemoryScope::Global,
        ))
        .await
        .expect("first");
    engine
        .remember(remember(
            "Format Rust code with cargo fmt before pushing changes.",
            MemoryScope::Global,
        ))
        .await
        .expect("second");
    let store = MarkdownStore::new(roots);
    let plan = consolidation::consolidate(&store, MemoryScope::Global).expect("consolidate");
    assert_eq!(plan.merged, 1);
    let active = store
        .scan(&[MemoryScope::Global])
        .expect("scan")
        .entries
        .into_iter()
        .filter(|located| !located.entry.is_superseded())
        .count();
    assert_eq!(active, 1);
}

#[tokio::test]
async fn snapshot_diff_and_rollback_round_trip() {
    if !SnapshotRepo::git_available().await {
        return;
    }
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(project_roots(&dir));
    engine
        .remember(remember(
            "Run the workspace check before landing a change.",
            MemoryScope::Project,
        ))
        .await
        .expect("remember");
    engine
        .consolidate(MemoryScope::Project)
        .await
        .expect("baseline");

    engine
        .remember(remember(
            "Run the workspace check before landing a change every time.",
            MemoryScope::Project,
        ))
        .await
        .expect("duplicate");
    let plan = engine
        .consolidate(MemoryScope::Project)
        .await
        .expect("merge");
    assert_eq!(plan.merged, 1);

    let diff = engine
        .consolidation_diff(None)
        .await
        .expect("diff")
        .expect("consolidation diff");
    assert!(!diff.files.is_empty());
    assert!(!diff.commit_id.is_empty());

    let rollback = engine
        .rollback_consolidation(&diff.commit_id)
        .await
        .expect("rollback");
    assert!(rollback.restored_files >= 1);
    let active = engine
        .list(Default::default())
        .await
        .expect("list")
        .entries
        .len();
    assert_eq!(active, 2);
    assert!(engine
        .consolidation_diff(None)
        .await
        .expect("diff after rollback")
        .is_none());
}

#[tokio::test]
async fn cloud_config_never_persists_the_api_key() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));
    let view = engine
        .set_cloud_embedding_config(super::types::CloudEmbeddingConfigWrite {
            enabled: false,
            endpoint: "https://api.example.com/v1".to_string(),
            model: "text-embedding-3-small".to_string(),
            api_key: None,
        })
        .await
        .expect("settings");
    assert!(!view.enabled);
    assert!(!view.has_api_key);

    let secret = "sk-test-1234567890";
    let view = engine
        .set_cloud_embedding_config(super::types::CloudEmbeddingConfigWrite {
            enabled: true,
            endpoint: "https://api.example.com/v1".to_string(),
            model: "text-embedding-3-small".to_string(),
            api_key: Some(secret.to_string()),
        })
        .await
        .expect("settings with key");
    assert!(view.has_api_key);
    assert_ne!(view.api_key_masked.as_deref(), Some(secret));

    let config_path = engine.roots().config_file.clone();
    let raw = std::fs::read_to_string(&config_path).expect("config file");
    assert!(!raw.contains(secret));
    assert!(raw.contains("text-embedding-3-small"));

    let view = engine
        .set_cloud_embedding_config(super::types::CloudEmbeddingConfigWrite {
            enabled: false,
            endpoint: String::new(),
            model: String::new(),
            api_key: Some(String::new()),
        })
        .await
        .expect("clear");
    assert!(!view.has_api_key);
}

#[tokio::test]
async fn mcp_tools_remember_search_forget() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));

    let remembered = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_REMEMBER,
        &json!({ "text": "The repo uses pnpm workspaces.", "durability": "evergreen" }),
    )
    .await
    .expect("remember tool");
    let id = remembered["entry"]["id"].as_str().expect("id").to_string();

    let found = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_SEARCH,
        &json!({ "query": "pnpm workspaces" }),
    )
    .await
    .expect("search tool");
    assert_eq!(found["hits"].as_array().expect("hits").len(), 1);

    let forgotten = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_FORGET,
        &json!({ "id": id }),
    )
    .await
    .expect("forget tool");
    assert_eq!(forgotten["forgotten"], json!(true));

    let err = super::mcp_tools::handle_tool_call(&engine, "memory_unknown", &json!({}))
        .await
        .expect_err("unknown tool");
    assert!(err.to_string().contains("unknown memory tool"));
}

#[tokio::test]
async fn summary_stays_small() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));
    for index in 0..12 {
        engine
            .remember(remember(
                &format!("Preference {index}: keep chat responses concise and factual."),
                MemoryScope::Global,
            ))
            .await
            .expect("remember");
    }
    let summary = engine.summary(1_500).await.expect("summary");
    assert!(summary.starts_with("# Memory"));
    assert!(summary.len() <= 2_000);
}

#[tokio::test]
async fn remember_tool_emits_near_duplicate_warning_and_skips_when_superseding() {
    let dir = TempDir::new().expect("temp dir");
    let engine = open_engine(roots_in(&dir));

    let first = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_REMEMBER,
        &json!({
            "text": "Release pipeline deploys to staging before production validation.",
            "scope": "global",
            "durability": "evergreen"
        }),
    )
    .await
    .expect("first remember");
    assert!(first.get("near_duplicate_warning").is_none());
    let first_id = first["entry"]["id"].as_str().expect("first id").to_string();

    // Writing a near-duplicate without `supersedes` still persists idempotently but attaches a merge hint.
    let dup = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_REMEMBER,
        &json!({
            "text": "Release pipeline deploys to staging before production validation always.",
            "scope": "global",
            "durability": "evergreen"
        }),
    )
    .await
    .expect("duplicate remember");
    assert_eq!(dup["ok"], json!(true));
    let warning = dup
        .get("near_duplicate_warning")
        .expect("near_duplicate_warning should be present");
    assert_eq!(warning["existingId"], json!(first_id));
    assert!(warning["similarity"].as_f64().unwrap() >= 0.80);
    assert!(warning["suggestion"]
        .as_str()
        .unwrap()
        .contains("supersedes"));

    // Explicitly superseding does not emit a duplicate warning.
    let replaced = super::mcp_tools::handle_tool_call(
        &engine,
        super::mcp_tools::TOOL_MEMORY_REMEMBER,
        &json!({
            "text": "Release pipeline deploys to staging before production validation.",
            "scope": "global",
            "supersedes": first_id
        }),
    )
    .await
    .expect("supersede remember");
    assert!(replaced.get("near_duplicate_warning").is_none());
}

#[tokio::test]
async fn consolidation_merges_cross_topic_near_exact_duplicates_keeping_evergreen() {
    let dir = TempDir::new().expect("temp dir");
    let roots = roots_in(&dir);
    let store = MarkdownStore::new(roots.clone());

    let mut req_evergreen = remember(
        "Production database backups run nightly at 02:00 UTC.",
        MemoryScope::Global,
    );
    req_evergreen.topic = Some("ops".to_string());
    req_evergreen.durability = Some(MemoryDurability::Evergreen);
    let keeper = store.remember(&req_evergreen).expect("evergreen");

    let mut req_episodic = remember(
        "Production database backups run nightly at 02:00 UTC.",
        MemoryScope::Global,
    );
    req_episodic.topic = Some("notes".to_string());
    req_episodic.durability = Some(MemoryDurability::Episodic);
    let dup = store.remember(&req_episodic).expect("episodic");

    let plan = consolidation::consolidate(&store, MemoryScope::Global).expect("consolidate");
    assert_eq!(plan.merged, 1, "cross-topic exact duplicate must be merged");

    let scan = store.scan(&[MemoryScope::Global]).expect("scan");
    let active_ids: Vec<&str> = scan.active().map(|e| e.entry.id.as_str()).collect();
    assert!(active_ids.contains(&keeper.id.as_str()));
    assert!(!active_ids.contains(&dup.id.as_str()));
}

#[tokio::test]
async fn read_snapshot_hot_query_cache_serves_repeated_queries_and_invalidates_on_write() {
    use super::engine::MemoryReadSnapshot;

    let dir = TempDir::new().expect("temp dir");
    let roots = roots_in(&dir);
    let engine = open_engine(roots.clone());
    engine
        .remember(remember(
            "Telemetry uses Prometheus histograms for latency tracking.",
            MemoryScope::Global,
        ))
        .await
        .expect("seed");

    let snap1 = MemoryReadSnapshot::load(&roots).expect("snap1");
    let req = MemorySearchRequest {
        query: "Prometheus histograms".to_string(),
        limit: Some(5),
        ..Default::default()
    };
    let first = snap1.search_keyword(req.clone()).expect("first search");
    let second = snap1.search_keyword(req.clone()).expect("cached search");
    assert_eq!(first.hits.len(), 1);
    assert_eq!(second.hits.len(), 1);
    assert_eq!(first.hits[0].entry.id, second.hits[0].entry.id);

    // Write a new matching memory: a fresh snapshot has a new version tag and sees both entries.
    engine
        .remember(remember(
            "Prometheus histograms bucket latency in milliseconds.",
            MemoryScope::Global,
        ))
        .await
        .expect("second seed");

    let snap2 = MemoryReadSnapshot::load(&roots).expect("snap2");
    assert!(!snap1.same_version(&snap2));
    let refreshed = snap2.search_keyword(req).expect("refreshed search");
    assert_eq!(refreshed.hits.len(), 2);
}
