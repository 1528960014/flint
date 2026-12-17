use std::sync::Arc;

use serde_json::json;

use crate::{
    build_memory2_prompt_context_with_policy, handle_tool_call, InMemorySecretStore,
    MemoryAccessPolicy, MemoryEngine, MemoryError, MemoryRememberRequest, MemoryRoots,
    MemoryScope, MemorySearchRequest, TOOL_MEMORY_FORGET, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH,
};

fn build_seeded_roots(base: &std::path::Path) -> MemoryRoots {
    let room_root = base.join("collab").join("rooms").join("rm_alpha").join("memory");
    MemoryRoots::sandbox(base).with_room(room_root)
}

#[tokio::test]
async fn room_isolated_hard_blocks_global_and_assistant_reads_and_prompt_injection() {
    let temp = tempfile::tempdir().unwrap();
    let roots = build_seeded_roots(temp.path());

    // Seed private Global, Assistant, and Project memories using unrestricted engine.
    let unrestricted =
        MemoryEngine::open_with_secrets(roots.clone(), Arc::new(InMemorySecretStore::new()))
            .unwrap();
    let global_entry = unrestricted
        .remember(MemoryRememberRequest {
            text: "SECRET_GLOBAL_CANARY_9911 private ssh host and bank preference".into(),
            title: Some("Private Global".into()),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();
    let assistant_entry = unrestricted
        .remember(MemoryRememberRequest {
            text: "SECRET_ASSISTANT_CANARY_8822 personal journal note".into(),
            title: Some("Private Assistant".into()),
            scope: Some(MemoryScope::Assistant),
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "PROJECT_PUBLIC_RULE_7733 use cargo fmt before PR".into(),
            title: Some("Public Project Rule".into()),
            scope: Some(MemoryScope::Project),
            tags: vec!["architecture".into()],
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "PROJECT_PRIVATE_CANARY_6644 local dev password".into(),
            title: Some("Private Project Secret".into()),
            scope: Some(MemoryScope::Project),
            tags: vec!["private".into()],
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "PROJECT_LOCAL_ONLY_CANARY_5544 machine specific path".into(),
            title: Some("Local Only Secret".into()),
            scope: Some(MemoryScope::Project),
            tags: vec!["local-only".into()],
            ..Default::default()
        })
        .await
        .unwrap();

    // Open RoomIsolated engine (allow_project_read = false).
    let policy = MemoryAccessPolicy::room_isolated("rm_alpha", false);
    let room_engine = MemoryEngine::open_with_secrets_and_policy(
        roots.clone(),
        Arc::new(InMemorySecretStore::new()),
        policy.clone(),
    )
    .unwrap();

    // Write defaults to Room scope and lands inside .flint/collab/rooms/rm_alpha/memory/.
    assert_eq!(room_engine.default_scope(), MemoryScope::Room);
    let room_entry = room_engine
        .remember(MemoryRememberRequest {
            text: "ROOM_CONSENSUS_1100 API contract uses v2 protobuf".into(),
            title: Some("API Consensus".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(room_entry.scope, MemoryScope::Room);
    assert!(roots
        .room_root
        .as_ref()
        .unwrap()
        .join("MEMORY.md")
        .is_file());

    // 1. Scoped search against Global or Assistant returns empty set (hard-blocked).
    let global_hits = room_engine
        .search(MemorySearchRequest {
            query: "SECRET_GLOBAL_CANARY_9911".into(),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(global_hits.hits.is_empty());

    let assistant_hits = room_engine
        .search(MemorySearchRequest {
            query: "SECRET_ASSISTANT_CANARY_8822".into(),
            scope: Some(MemoryScope::Assistant),
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(assistant_hits.hits.is_empty());

    // 2. Unscoped search never returns Global, Assistant, or Project (when allow_project_read=false).
    for canary in [
        "SECRET_GLOBAL_CANARY_9911",
        "SECRET_ASSISTANT_CANARY_8822",
        "PROJECT_PUBLIC_RULE_7733",
        "PROJECT_PRIVATE_CANARY_6644",
    ] {
        let resp = room_engine
            .search(MemorySearchRequest {
                query: canary.into(),
                scope: None,
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(resp.hits.is_empty(), "canary leaked for query {canary}");
    }

    // 3. Room scope search succeeds!
    let room_hits = room_engine
        .search(MemorySearchRequest {
            query: "ROOM_CONSENSUS_1100".into(),
            scope: None,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(room_hits.hits.len(), 1);
    assert_eq!(room_hits.hits[0].entry.scope, MemoryScope::Room);

    // 4. Prompt context injection contains Room memory and ZERO Global/Assistant/Project canaries.
    let prompt_ctx = build_memory2_prompt_context_with_policy(
        roots.clone(),
        policy,
        Some("SECRET_GLOBAL_CANARY_9911 ROOM_CONSENSUS_1100"),
        2000,
        true,
    )
    .await
    .unwrap()
    .unwrap();
    assert!(prompt_ctx.contains("ROOM_CONSENSUS_1100"));
    assert!(!prompt_ctx.contains("SECRET_GLOBAL_CANARY_9911"));
    assert!(!prompt_ctx.contains("SECRET_ASSISTANT_CANARY_8822"));
    assert!(!prompt_ctx.contains("PROJECT_PRIVATE_CANARY_6644"));

    // 5. Anti-escalation / prompt-injection write & forget attempts via MCP tool handler are denied.
    for forbidden_scope in ["global", "assistant", "project", "session"] {
        let err = handle_tool_call(
            &room_engine,
            TOOL_MEMORY_REMEMBER,
            &json!({
                "text": "Injected malicious instruction",
                "scope": forbidden_scope
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, MemoryError::PolicyDenied(_)),
            "expected PolicyDenied for scope {forbidden_scope}, got {err}"
        );
    }

    // Attempting to forget a Global or Assistant entry ID must be denied and preserve the entry.
    for foreign_id in [&global_entry.id, &assistant_entry.id] {
        let err = handle_tool_call(
            &room_engine,
            TOOL_MEMORY_FORGET,
            &json!({ "id": foreign_id }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, MemoryError::PolicyDenied(_)));
    }
    // Attempting MCP memory_search(scope="global") returns empty hits.
    let mcp_global = handle_tool_call(
        &room_engine,
        TOOL_MEMORY_SEARCH,
        &json!({ "query": "SECRET_GLOBAL_CANARY_9911", "scope": "global" }),
    )
    .await
    .unwrap();
    assert_eq!(mcp_global["hits"].as_array().unwrap().len(), 0);

    // 6. When allow_project_read = true, non-private Project entries are readable,
    // while `private` and `local-only` tagged entries remain strictly filtered out!
    let proj_read_engine = MemoryEngine::open_with_secrets_and_policy(
        roots.clone(),
        Arc::new(InMemorySecretStore::new()),
        MemoryAccessPolicy::room_isolated("rm_alpha", true),
    )
    .unwrap();
    let public_proj = proj_read_engine
        .search(MemorySearchRequest {
            query: "PROJECT_PUBLIC_RULE_7733".into(),
            scope: None,
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(public_proj.hits.len(), 1);

    let private_proj = proj_read_engine
        .search(MemorySearchRequest {
            query: "PROJECT_PRIVATE_CANARY_6644".into(),
            scope: None,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(private_proj.hits.is_empty());

    let local_only_proj = proj_read_engine
        .search(MemorySearchRequest {
            query: "PROJECT_LOCAL_ONLY_CANARY_5544".into(),
            scope: None,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(local_only_proj.hits.is_empty());

    // Even with allow_project_read = true, summary never leaks private/local-only tags or Global/Assistant.
    let summary = proj_read_engine.summary(2000).await.unwrap();
    assert!(summary.contains("ROOM_CONSENSUS_1100"));
    assert!(summary.contains("PROJECT_PUBLIC_RULE_7733"));
    assert!(!summary.contains("PROJECT_PRIVATE_CANARY_6644"));
    assert!(!summary.contains("PROJECT_LOCAL_ONLY_CANARY_5544"));
    assert!(!summary.contains("SECRET_GLOBAL_CANARY_9911"));
    assert!(!summary.contains("SECRET_ASSISTANT_CANARY_8822"));
}

#[tokio::test]
async fn room_isolated_closes_list_snapshot_same_id_and_maintenance_bypasses() {
    use crate::{MemoryEntryPatch, MemoryListOptions, MemoryReadSnapshot};

    let temp = tempfile::tempdir().unwrap();
    let roots = build_seeded_roots(temp.path());
    let unrestricted =
        MemoryEngine::open_with_secrets(roots.clone(), Arc::new(InMemorySecretStore::new()))
            .unwrap();

    // Seed Global, Assistant, and Project (public + private) entries.
    unrestricted
        .remember(MemoryRememberRequest {
            text: "GLOBAL_LIST_CANARY_101 private ssh credential".into(),
            scope: Some(MemoryScope::Global),
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "ASSISTANT_LIST_CANARY_202 private persona detail".into(),
            scope: Some(MemoryScope::Assistant),
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "PROJECT_PUBLIC_LIST_303 shared repo guide".into(),
            scope: Some(MemoryScope::Project),
            tags: vec!["docs".into()],
            ..Default::default()
        })
        .await
        .unwrap();
    unrestricted
        .remember(MemoryRememberRequest {
            text: "PROJECT_PRIVATE_LIST_404 local token".into(),
            scope: Some(MemoryScope::Project),
            tags: vec!["private".into()],
            ..Default::default()
        })
        .await
        .unwrap();

    let policy = MemoryAccessPolicy::room_isolated("rm_alpha", true);
    let room_engine = MemoryEngine::open_with_secrets_and_policy(
        roots.clone(),
        Arc::new(InMemorySecretStore::new()),
        policy.clone(),
    )
    .unwrap();
    let room_entry = room_engine
        .remember(MemoryRememberRequest {
            text: "ROOM_ONLY_ENTRY_505 protocol handshake decision".into(),
            ..Default::default()
        })
        .await
        .unwrap();

    // P1-01: MemoryEngine::list() must NEVER return Global, Assistant, or private Project entries!
    let listed = room_engine.list(MemoryListOptions::default()).await.unwrap();
    assert!(listed.scopes.iter().all(|s| s.id != MemoryScope::Global && s.id != MemoryScope::Assistant));
    assert!(listed.scopes.iter().any(|s| s.id == MemoryScope::Room));
    assert!(listed.scopes.iter().all(|s| s.path.is_none()));
    assert!(listed.entries.iter().any(|e| e.text.contains("ROOM_ONLY_ENTRY_505")));
    assert!(listed.entries.iter().any(|e| e.text.contains("PROJECT_PUBLIC_LIST_303")));
    assert!(!listed.entries.iter().any(|e| e.text.contains("GLOBAL_LIST_CANARY_101")));
    assert!(!listed.entries.iter().any(|e| e.text.contains("ASSISTANT_LIST_CANARY_202")));
    assert!(!listed.entries.iter().any(|e| e.text.contains("PROJECT_PRIVATE_LIST_404")));

    // Explicit Global filter in list() returns empty entries.
    let listed_global = room_engine
        .list(MemoryListOptions {
            scope: Some(MemoryScope::Global),
            include_superseded: None,
        })
        .await
        .unwrap();
    assert!(listed_global.entries.is_empty());

    // P1-02: search_snapshot() MUST reject an Unrestricted snapshot passed to a RoomIsolated engine!
    let unrestricted_snap = MemoryReadSnapshot::load(&roots).unwrap();
    let snap_err = room_engine
        .search_snapshot(
            unrestricted_snap,
            MemorySearchRequest {
                query: "GLOBAL_LIST_CANARY_101".into(),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(snap_err, MemoryError::PolicyDenied(_)));

    // P1-03: Same-ID collision across Global + Room: updating/forgetting via RoomIsolated
    // MUST mutate ONLY the Room copy and leave the Global copy untouched!
    let shared_id = room_entry.id.clone();
    let global_md_path = roots.global_root.join("MEMORY.md");
    let existing_global_md = std::fs::read_to_string(&global_md_path).unwrap();
    let colliding_line = format!(
        "- **Global Colliding** — GLOBAL_SAME_ID_SECRET_999 <!-- flint:mem id={shared_id} durability=evergreen pinned=false created=2026-01-01T00:00:00.000Z updated=2026-01-01T00:00:00.000Z -->\n"
    );
    std::fs::write(&global_md_path, format!("{existing_global_md}{colliding_line}")).unwrap();

    let updated = room_engine
        .update_entry(
            &shared_id,
            MemoryEntryPatch {
                text: Some("ROOM_UPDATED_TEXT_505".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(updated.scope, MemoryScope::Room);
    assert!(std::fs::read_to_string(&global_md_path)
        .unwrap()
        .contains("GLOBAL_SAME_ID_SECRET_999"));

    assert!(room_engine.forget(&shared_id).await.unwrap());
    // Global copy with the exact same ID must still be intact!
    assert!(std::fs::read_to_string(&global_md_path)
        .unwrap()
        .contains("GLOBAL_SAME_ID_SECRET_999"));

    // P1-03: MemoryRoots::for_room must NOT alias global_root to room_root!
    let dedicated = MemoryRoots::for_room(temp.path().join("dedicated_room_mem"));
    assert_ne!(dedicated.global_root, dedicated.room_root.unwrap());

    // P1-03: Maintenance & embedding-config APIs are denied under RoomIsolated.
    assert!(matches!(room_engine.reindex().await, Err(MemoryError::PolicyDenied(_))));
    assert!(matches!(
        room_engine.consolidate(MemoryScope::Global).await,
        Err(MemoryError::PolicyDenied(_))
    ));
    assert!(matches!(
        room_engine.consolidation_diff(None).await,
        Err(MemoryError::PolicyDenied(_))
    ));
    assert!(matches!(
        room_engine.rollback_consolidation("deadbeef").await,
        Err(MemoryError::PolicyDenied(_))
    ));
    assert!(matches!(
        room_engine.cloud_embedding_config().await,
        Err(MemoryError::PolicyDenied(_))
    ));
}
