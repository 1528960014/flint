//! Exercise the same wire arguments, Markdown files and headless maintenance
//! APIs used by a host. No Tauri, model service, user profile or network.
use std::{fs, sync::Arc};

use async_trait::async_trait;
use flint_memory2::{
    consolidate, handle_tool_call,
    maintenance::{run_consolidation_if_due, run_digest_sweep, DigestModel, MaintenanceWorkspace},
    InMemorySecretStore, MarkdownStore, MemoryEngine, MemoryRememberRequest, MemoryResult,
    MemoryRoots, MemoryScope, TOOL_MEMORY_REMEMBER, TOOL_MEMORY_SEARCH,
};
use serde_json::json;

fn open(roots: &MemoryRoots) -> MemoryEngine {
    MemoryEngine::open_with_secrets(roots.clone(), Arc::new(InMemorySecretStore::new())).unwrap()
}

#[tokio::test]
async fn legacy_mcp_writes_survive_reopen_and_top_k_limits_real_hits() {
    let temp = tempfile::tempdir().unwrap();
    let roots = MemoryRoots::new(temp.path().join("memory"));
    let writer = open(&roots);
    let mut saved = Vec::new();
    for text in [
        "The heliostat mirror is calibrated monthly.",
        "The heliostat checklist lives in the observatory.",
        "The heliostat controller records encoder drift.",
    ] {
        let result = handle_tool_call(&writer, TOOL_MEMORY_REMEMBER, &json!({"content": text}))
            .await
            .unwrap();
        assert_eq!(result["entry"]["text"], text);
        saved.push(result["entry"]["id"].as_str().unwrap().to_owned());
    }
    drop(writer);

    let reader = open(&roots);
    for (args, count) in [
        (json!({"query":"heliostat"}), 3),
        (json!({"query":"heliostat","top_k":1}), 1),
        (json!({"query":"heliostat","top_k":1,"limit":2}), 2),
    ] {
        let response = handle_tool_call(&reader, TOOL_MEMORY_SEARCH, &args)
            .await
            .unwrap();
        let hits = response["hits"].as_array().unwrap();
        assert_eq!(hits.len(), count, "arguments: {args}");
        let ids: std::collections::HashSet<_> = hits
            .iter()
            .map(|hit| hit["entry"]["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), count);
        assert!(ids.iter().all(|id| saved.iter().any(|s| s.as_str() == *id)));
    }
}

#[tokio::test]
async fn canonical_text_wins_and_aliases_do_not_bypass_validation() {
    let temp = tempfile::tempdir().unwrap();
    let engine = open(&MemoryRoots::new(temp.path().join("memory")));
    let result = handle_tool_call(
        &engine,
        TOOL_MEMORY_REMEMBER,
        &json!({"text":"The inspection interval is weekly.","content":"Old draft."}),
    )
    .await
    .unwrap();
    assert_eq!(
        result["entry"]["text"],
        "The inspection interval is weekly."
    );
    for (operation, args) in [
        (
            TOOL_MEMORY_REMEMBER,
            json!({"text":null,"content":"Do not persist this fallback."}),
        ),
        (TOOL_MEMORY_SEARCH, json!({"query":"inspection","top_k":0})),
        (
            TOOL_MEMORY_SEARCH,
            json!({"query":"inspection","top_k":"2"}),
        ),
    ] {
        assert!(
            handle_tool_call(&engine, operation, &args).await.is_err(),
            "{args}"
        );
    }
    assert_eq!(
        MarkdownStore::new(engine.roots().clone())
            .scan_all()
            .unwrap()
            .active()
            .count(),
        1
    );
}

const CLOCK: u64 = 1_800_000_000_000;
const FACT_A: &str = "Keep the furnace calibration sheet in the green binder.";
const FACT_B: &str = "The optics review takes place every Wednesday.";

// The fake is only a model: discovery, transcript projection, cursor persistence,
// deduplication and the search index are all production code.
struct DigestTurn {
    expected: &'static str,
    facts: &'static [&'static str],
}

#[async_trait]
impl DigestModel for DigestTurn {
    async fn complete(&self, _: &str, transcript: &str) -> MemoryResult<String> {
        assert_eq!(transcript.matches("[Turn ").count(), 1, "{transcript}");
        assert!(transcript.contains(self.expected), "{transcript}");
        let rows: Vec<_> = self.facts.iter().map(|text| json!({"text":text})).collect();
        Ok(json!({"memories": rows}).to_string())
    }
}

#[tokio::test]
async fn headless_digest_resumes_at_the_next_turn_without_reinserting_known_facts() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let global = MemoryRoots::new(base.join("global"));
    let workspace = base.join("workspace");
    let ws = MaintenanceWorkspace {
        roots: global
            .clone()
            .with_project(workspace.join("memory"), &workspace),
        sessions_dir: workspace.join("sessions"),
        default_scope: MemoryScope::Project,
    };
    let session = ws.sessions_dir.join("planning");
    fs::create_dir_all(session.join("turns")).unwrap();
    fs::write(session.join("metadata.json"), json!({
        "sessionId":"planning", "lastActiveAt": CLOCK - 600_000, "lastTurn":{"status":"completed"}
    }).to_string()).unwrap();
    for (index, text, facts) in [
        (0, FACT_A, &[FACT_A][..]),
        (1, FACT_B, &[FACT_A, FACT_B][..]),
    ] {
        fs::write(session.join(format!("turns/turn-{index:04}.json")), json!({
            "sessionId":"planning","turnIndex":index,"status":"completed","userMessage":{"content":text}
        }).to_string()).unwrap();
        let model = DigestTurn {
            expected: text,
            facts,
        };
        let sweep = run_digest_sweep(&global, std::slice::from_ref(&ws), &model, CLOCK)
            .await
            .unwrap();
        assert!(sweep.failures.is_empty(), "{:?}", sweep.failures);
        assert_eq!((sweep.completed, sweep.written), (1, 1));
        let idle = run_digest_sweep(&global, std::slice::from_ref(&ws), &model, CLOCK)
            .await
            .unwrap();
        assert!(idle.failures.is_empty());
        assert_eq!((idle.completed, idle.written), (0, 0));
    }
    let store = MarkdownStore::new(ws.roots.clone());
    let rows = store.scan_all().unwrap();
    let mut facts: Vec<_> = rows
        .active()
        .map(|row| {
            assert_eq!(row.entry.scope, MemoryScope::Project);
            assert_eq!(row.entry.source.as_deref(), Some("session-digest:planning"));
            row.entry.text.as_str()
        })
        .collect();
    facts.sort_unstable();
    assert_eq!(facts, [FACT_A, FACT_B]);

    let reader = open(&ws.roots);
    for (term, expected) in [("calibration", FACT_A), ("optics", FACT_B)] {
        let found = handle_tool_call(
            &reader,
            TOOL_MEMORY_SEARCH,
            &json!({"query":term,"top_k":1}),
        )
        .await
        .unwrap();
        assert_eq!(found["hits"][0]["entry"]["text"], expected);
    }
}

#[tokio::test]
async fn persisted_maintenance_cooldown_and_history_preserving_merge_without_desktop() {
    let temp = tempfile::tempdir().unwrap();
    let roots = MemoryRoots::new(temp.path().join("memory"));
    // A tick on a new profile persists the actual scheduler watermark but
    // has nothing to snapshot. Do not create a Git commit in this suite.
    assert_eq!(
        run_consolidation_if_due(&roots, &[], CLOCK).await.unwrap(),
        0
    );
    let store = MarkdownStore::new(roots.clone());
    let request = MemoryRememberRequest {
        text: FACT_A.into(),
        topic: Some("manual".into()),
        ..Default::default()
    };
    let first = store.remember(&request).unwrap();
    let keeper = store
        .remember(&MemoryRememberRequest {
            pinned: true,
            ..request.clone()
        })
        .unwrap();
    let distinct = store
        .remember(&MemoryRememberRequest {
            text: FACT_B.into(),
            ..request
        })
        .unwrap();
    // A non-owned snapshot marker must stay untouched. The first tick must
    // skip this work; precisely at six hours we must reach snapshot validation
    // (not silently skip the new work or mutate before securing history).
    let marker = roots.global_root.join(".git");
    fs::write(&marker, "not a standalone Memory snapshot").unwrap();
    let due = CLOCK + 6 * 60 * 60 * 1_000;
    assert_eq!(
        run_consolidation_if_due(&roots, &[], due - 1)
            .await
            .unwrap(),
        0
    );
    let err = run_consolidation_if_due(&roots, &[], due)
        .await
        .unwrap_err();
    assert!(
        matches!(err, flint_memory2::MemoryError::SnapshotUnavailable { .. }),
        "{err}"
    );
    assert_eq!(
        fs::read_to_string(marker).unwrap(),
        "not a standalone Memory snapshot"
    );
    assert_eq!(store.scan_all().unwrap().active().count(), 3);

    // Exercise the public merge policy without a Git snapshot. Merging is
    // not deletion, and another pass must leave the same winner and history.
    let plan = consolidate(&store, MemoryScope::Global).unwrap();
    assert_eq!((plan.merged, plan.pruned), (1, 0));
    let scan = store.scan_all().unwrap();
    assert_eq!(scan.entries.len(), 3);
    assert_eq!(scan.active().count(), 2);
    assert_eq!(
        scan.find(&first.id).unwrap().entry.superseded_by.as_deref(),
        Some(keeper.id.as_str())
    );
    assert_eq!(scan.find(&keeper.id).unwrap().entry, keeper);
    assert_eq!(scan.find(&distinct.id).unwrap().entry, distinct);
    assert!(!consolidate(&store, MemoryScope::Global).unwrap().changed());
}
