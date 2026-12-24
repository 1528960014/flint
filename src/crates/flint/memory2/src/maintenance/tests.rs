//! Exercise the one-shot host API against the on-disk legacy session and cursor formats.
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use async_trait::async_trait;
use serde_json::{json, Value};
use tempfile::TempDir;

use super::{
    cleanup_empty_session_dirs, run_consolidation_if_due, run_digest_sweep, run_embedding_backfill,
    DigestModel, DigestSweepReport, MaintenanceWorkspace,
};
use crate::{
    text_similarity, MarkdownStore, MemoryDurability, MemoryError, MemoryRememberRequest,
    MemoryResult, MemoryRoots, MemoryScope,
};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const WEEK: u64 = 7 * 24 * HOUR;
const NOW: u64 = 1_800_000_000_000;
const NO_FACTS: &str = r#"{"memories":[]}"#;

struct Sandbox {
    _temp: TempDir,
    global: MemoryRoots,
    ws: MaintenanceWorkspace,
}

impl Sandbox {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        // Use the real spelling of the temp path (e.g. /private/var on macOS).
        let base = temp.path().canonicalize().unwrap();
        let global = MemoryRoots::new(base.join("memory"));
        let project = base.join("workspace");
        let ws = MaintenanceWorkspace {
            sessions_dir: project.join("sessions"),
            roots: global
                .clone()
                .with_project(project.join("memory"), &project),
            default_scope: MemoryScope::Project,
        };
        fs::create_dir_all(&ws.sessions_dir).unwrap();
        Self {
            _temp: temp,
            global,
            ws,
        }
    }

    fn session(&self, id: &str, idle_ms: u64, extra: Value) {
        let dir = self.ws.sessions_dir.join(id);
        fs::create_dir_all(dir.join("turns")).unwrap();
        let mut metadata = json!({
            "sessionId": id,
            "lastActiveAt": NOW - idle_ms,
            "lastTurn": {"status": "completed"},
            "turnCount": 1 // Deliberately stale; not a watermark.
        });
        metadata
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        write_json(&dir.join("metadata.json"), &metadata);
    }

    fn turn_path(&self, id: &str, n: usize) -> PathBuf {
        self.ws
            .sessions_dir
            .join(id)
            .join("turns")
            .join(format!("turn-{n:04}.json"))
    }

    fn turn(&self, id: &str, n: usize, user: &str, assistant: &str) {
        write_json(
            &self.turn_path(id, n),
            &json!({
                "sessionId": id, "turnIndex": n, "status": "completed",
                "userMessage": {"content": user},
                "modelRounds": [{"textItems": [{"content": assistant}]}]
            }),
        );
    }

    // Do not share state DTOs or path constants with the implementation: a rename
    // or a silent reset would otherwise migrate both the test and its subject.
    fn cursor_file(&self) -> PathBuf {
        self.global
            .global_root
            .join(".index/auto-digest-state.json")
    }

    fn seed_state(&self, value: &Value) {
        let path = self.cursor_file();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        write_json(&path, value);
    }

    fn state(&self) -> Value {
        serde_json::from_slice(&fs::read(self.cursor_file()).unwrap()).unwrap()
    }

    async fn sweep(&self, model: &dyn DigestModel, now: u64) -> DigestSweepReport {
        run_digest_sweep(&self.global, std::slice::from_ref(&self.ws), model, now)
            .await
            .unwrap()
    }
}

fn write_json(path: &Path, value: &Value) {
    fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
}

struct RecordingModel {
    answer: Option<String>,
    inputs: Mutex<Vec<(String, String)>>,
}

impl RecordingModel {
    fn new(answer: &str) -> Self {
        Self {
            answer: Some(answer.into()),
            inputs: Mutex::default(),
        }
    }

    fn transcripts(&self) -> Vec<String> {
        self.inputs
            .lock()
            .unwrap()
            .iter()
            .map(|(_, t)| t.clone())
            .collect()
    }
}

#[async_trait]
impl DigestModel for RecordingModel {
    async fn complete(&self, system: &str, transcript: &str) -> MemoryResult<String> {
        self.inputs
            .lock()
            .unwrap()
            .push((system.into(), transcript.into()));
        self.answer
            .clone()
            .ok_or_else(|| MemoryError::Unavailable("synthetic failure".into()))
    }
}

#[cfg(unix)]
#[tokio::test]
async fn completed_lease_does_not_extend_into_an_overlapping_child_spawn() {
    let f = Sandbox::new();
    let lease = super::acquire_lease(&f.global).await.unwrap();
    // Like the descriptor in a forked child until exec: the same open file
    // description stays live even when the parent closes its descriptor.
    let child_fd = lease.file.try_clone().unwrap();
    assert!(super::acquire_lease(&f.global).await.is_err());
    drop(lease);
    let next = super::acquire_lease(&f.global).await.unwrap();
    drop(child_fd);
    assert!(super::acquire_lease(&f.global).await.is_err());
    drop(next);
}

#[tokio::test]
async fn legacy_cursor_drains_oldest_unread_six_at_a_time_across_restarts() {
    let f = Sandbox::new();
    let legacy = json!({
        "lastConsolidationAtMs": NOW - HOUR,
        "nextVersion": {"enabled": true},
        "sessions": {"long": {
            "lastDigestedTurnIndex": 2, "lastDigestedAtMs": NOW - 12 * HOUR,
            "lastFailedAtMs": null, "futureCursor": ["keep", 7]
        }}
    });
    f.seed_state(&legacy);
    for (id, idle, end) in [
        ("long", 11 * HOUR, 16),
        ("second", 3 * MINUTE, 0),
        ("third", WEEK, 0),
        ("active", 3 * MINUTE - 1, 0),
        ("expired", WEEK + 1, 0),
    ] {
        f.session(id, idle, json!({}));
        for n in (0..=end).rev() {
            f.turn(id, n, &format!("message/{id}/{n}"), "");
        }
    }

    let mut next = 3;
    let mut short_sessions = Vec::new();
    for tick in 0..6 {
        // Every invocation has a fresh model and only the persisted cursor.
        // Keep the clock fixed so the two near-boundary fixtures don't age in/out.
        let model = RecordingModel::new(NO_FACTS);
        let report = f.sweep(&model, NOW).await;
        assert!(report.failures.is_empty());
        let batches = model.transcripts();
        assert_eq!(report.completed, batches.len());
        assert!(batches.len() <= 2);
        if tick == 0 {
            assert_eq!(batches.len(), 2, "three eligible sessions, only two slots");
        }
        let state = f.state();
        let mut saw_long = false;
        for batch in batches {
            let messages: Vec<_> = batch
                .split_whitespace()
                .filter(|w| w.starts_with("message/"))
                .collect();
            if batch.contains("message/long/") {
                assert!(!saw_long, "one batch per session per tick");
                saw_long = true;
                let end = (next + 6).min(17);
                let expected: Vec<_> = (next..end).map(|n| format!("message/long/{n}")).collect();
                assert_eq!(messages, expected);
                assert!(!messages.is_empty());
                assert_eq!(state["sessions"]["long"]["lastDigestedTurnIndex"], end - 1);
                next = end;
            } else {
                assert_eq!(messages.len(), 1);
                short_sessions.push(messages[0].to_owned());
            }
        }
        if report.completed == 0 {
            assert_eq!(next, 17);
            break;
        }
    }
    short_sessions.sort();
    assert_eq!(short_sessions, ["message/second/0", "message/third/0"]);
    let state = f.state();
    assert_eq!(state["sessions"].as_object().unwrap().len(), 3);
    assert_eq!(state["sessions"]["long"]["lastDigestedTurnIndex"], 16);
    assert_eq!(
        state["sessions"]["long"]["futureCursor"],
        legacy["sessions"]["long"]["futureCursor"]
    );
    assert_eq!(
        state["lastConsolidationAtMs"],
        legacy["lastConsolidationAtMs"]
    );
    assert_eq!(state["nextVersion"], legacy["nextVersion"]);
}

#[tokio::test]
async fn admitted_backlog_survives_seven_day_cutoff_and_does_not_admit_ancient_new_work() {
    let f = Sandbox::new();
    for id in ["old-a", "old-b", "old-c"] {
        f.session(id, WEEK, json!({"status":"archived"}));
        for n in 0..8 {
            f.turn(id, n, &format!("{id}-message-{n}"), "");
        }
    }
    let model = RecordingModel::new(NO_FACTS);
    assert_eq!(f.sweep(&model, NOW).await.completed, 2);
    // One untouched session and two partial sessions would now age out.
    // This extra file is not part of the originally admitted tail.
    f.turn("old-a", 8, "not-admitted", "");
    for step in 1..=4 {
        f.sweep(&model, NOW + step * MINUTE).await;
    }
    let turns = model.transcripts().join("\n");
    assert!(!turns.contains("not-admitted"));
    let state = f.state();
    for id in ["old-a", "old-b", "old-c"] {
        for n in 0..8 {
            assert_eq!(turns.matches(&format!("{id}-message-{n}")).count(), 1);
        }
        assert_eq!(state["sessions"][id]["lastDigestedTurnIndex"], 7);
        assert!(state["sessions"][id]
            .get("pendingThroughTurnIndex")
            .is_none());
    }
}

#[tokio::test]
async fn legacy_backoff_does_not_hide_the_last_eligible_day_from_discovery() {
    let f = Sandbox::new();
    f.session("paused", WEEK, json!({}));
    f.turn("paused", 0, "unread before upgrade", "");
    f.seed_state(&json!({"sessions": {"paused": {
        "lastDigestedTurnIndex": null, "lastDigestedAtMs": 0, "lastFailedAtMs": NOW - MINUTE
    }}}));
    let model = RecordingModel::new(NO_FACTS);
    assert_eq!(f.sweep(&model, NOW).await.completed, 0);
    assert!(model.transcripts().is_empty());
    assert_eq!(f.sweep(&model, NOW + 15 * MINUTE).await.completed, 1);
    assert_eq!(model.transcripts().len(), 1);
    assert_eq!(f.state()["sessions"]["paused"]["lastDigestedTurnIndex"], 0);
}

#[tokio::test]
async fn opting_out_while_the_model_is_running_discards_its_output() {
    struct OptOut(PathBuf);
    #[async_trait]
    impl DigestModel for OptOut {
        async fn complete(&self, _: &str, _: &str) -> MemoryResult<String> {
            let mut metadata: Value = serde_json::from_slice(&fs::read(&self.0).unwrap()).unwrap();
            metadata["memoryMode"] = json!("disabled");
            write_json(&self.0, &metadata);
            Ok(
                r#"{"memories":[{"text":"Never persist a response to an opted out session."}]}"#
                    .into(),
            )
        }
    }
    let f = Sandbox::new();
    f.session("changed", HOUR, json!({}));
    f.turn("changed", 0, "durable preference", "");
    let report = f
        .sweep(
            &OptOut(f.ws.sessions_dir.join("changed/metadata.json")),
            NOW,
        )
        .await;
    assert_eq!((report.completed, report.written), (0, 0));
    assert!(f.state()["sessions"]["changed"]["lastDigestedTurnIndex"].is_null());
    assert!(MarkdownStore::new(f.ws.roots.clone())
        .scan_all()
        .unwrap()
        .entries
        .is_empty());
}

#[tokio::test]
async fn character_budget_defers_the_whole_next_turn() {
    let f = Sandbox::new();
    f.session("wide", HOUR, json!({}));
    for n in 0..7 {
        // 1,500 visible Unicode characters plus labels: three turns fit, four do
        // not. A byte limit or a truncated fourth turn would lose this boundary.
        let user = format!("begin-{n} {}", "界".repeat(650));
        let answer = format!("{} end-{n}", "文".repeat(850));
        f.turn("wide", n, &user, &answer);
    }
    for (start, end) in [(0, 2), (3, 5), (6, 6)] {
        let model = RecordingModel::new(NO_FACTS);
        let report = f.sweep(&model, NOW).await;
        assert_eq!(report.completed, 1);
        let calls = model.transcripts();
        assert_eq!(calls.len(), 1);
        let input = &calls[0];
        assert!(input.chars().count() <= 6_000);
        let markers: Vec<_> = input
            .split_whitespace()
            .filter(|w| w.starts_with("begin-") || w.starts_with("end-"))
            .collect();
        let expected: Vec<_> = (start..=end)
            .flat_map(|n| [format!("begin-{n}"), format!("end-{n}")])
            .collect();
        assert_eq!(markers, expected);
        assert_eq!(f.state()["sessions"]["wide"]["lastDigestedTurnIndex"], end);
    }
    assert_eq!(
        f.sweep(&RecordingModel::new(NO_FACTS), NOW).await.completed,
        0
    );
}

#[tokio::test]
async fn empty_completed_turn_advances_without_a_model_but_corruption_is_a_barrier() {
    let f = Sandbox::new();
    f.session("broken", HOUR, json!({}));
    f.turn("broken", 0, "", "");
    fs::write(f.turn_path("broken", 1), b"{unfinished").unwrap();
    f.turn("broken", 2, "later-turn", "");
    let model = RecordingModel::new(NO_FACTS);
    assert_eq!(f.sweep(&model, NOW).await.completed, 1);
    let before = f.state();
    assert_eq!(before["sessions"]["broken"]["lastDigestedTurnIndex"], 0);
    let failed = f.sweep(&model, NOW + 1).await;
    assert_eq!(failed.completed, 0);
    assert_eq!(failed.failures, [("broken".to_owned(), "read turns")]);
    assert_eq!(f.state()["sessions"]["broken"]["lastDigestedTurnIndex"], 0);
    assert!(model.transcripts().is_empty());

    f.turn("broken", 1, "repaired-turn", "");
    assert_eq!(f.sweep(&model, NOW + 1 + 15 * MINUTE).await.completed, 1);
    let calls = model.transcripts();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0]
            .split_whitespace()
            .filter(|w| w.ends_with("-turn"))
            .collect::<Vec<_>>(),
        ["repaired-turn", "later-turn"]
    );
    assert_eq!(f.state()["sessions"]["broken"]["lastDigestedTurnIndex"], 2);
}

#[tokio::test]
async fn corrupt_checkpoint_is_not_silently_reset() {
    let f = Sandbox::new();
    f.session("unread", HOUR, json!({}));
    f.turn("unread", 0, "visible", "");
    fs::create_dir_all(f.cursor_file().parent().unwrap()).unwrap();
    fs::write(f.cursor_file(), b"{broken").unwrap();
    let model = RecordingModel::new(NO_FACTS);
    assert!(
        run_digest_sweep(&f.global, std::slice::from_ref(&f.ws), &model, NOW)
            .await
            .is_err()
    );
    assert!(model.transcripts().is_empty());
    assert_eq!(fs::read(f.cursor_file()).unwrap().as_slice(), b"{broken");
}

#[tokio::test]
async fn only_visible_dialogue_from_eligible_sessions_reaches_the_model() {
    let f = Sandbox::new();
    for (id, policy) in [
        ("sub_worker", json!({})),
        ("flint-subagent-0123456789abcdef0123456789abcdef", json!({})),
        ("hidden", json!({"hidden": true})),
        ("worker", json!({"isSubagent": true})),
        ("kind", json!({"sessionKind": "subagent"})),
        ("ephemeral", json!({"sessionKind": "ephemeral_child"})),
        (
            "relationship",
            json!({"relationship": {"kind": "subagent"}}),
        ),
        ("nested-hidden", json!({"customMetadata": {"hidden": true}})),
        (
            "nested-worker",
            json!({"customMetadata": {"isSubagent": true}}),
        ),
        (
            "nested-kind",
            json!({"customMetadata": {"sessionKind": "ephemeralChild"}}),
        ),
        (
            "nested-link",
            json!({"customMetadata": {"relationship": {"kind": "subagent"}}}),
        ),
        ("off", json!({"memoryMode": "disabled"})),
        (
            "polluted",
            json!({"customMetadata": {"memoryMode": "polluted"}}),
        ),
    ] {
        f.session(id, HOUR, policy);
        f.turn(id, 0, &format!("PRIVATE-session-{id}"), "");
    }
    f.session("ordinary", HOUR, json!({
        "parentSessionId": "parent", "relationship": {"kind": "review", "parentSessionId": "parent"},
        "customMetadata": {"parentSessionId": "parent"}
    }));
    write_json(
        &f.turn_path("ordinary", 0),
        &json!({
            "sessionId": "ordinary", "turnIndex": 0, "status": "completed",
            "userMessage": {"content": [
                {"type": "text", "text": "visible-user\npassword = PRIVATE-password\nvisible-again"},
                {"type": "input_text", "text": "<flint_session_context>PRIVATE-context</flint_session_context>"},
                {"type": "input_text", "text": concat!("-----BEGIN ", "PRIVATE KEY-----\nPRIVATE-body\n-----END ", "PRIVATE KEY-----")},
                {"type": "image", "text": "PRIVATE-attachment"}
            ]},
            "modelRounds": [{
                "thinkingItems": [{"content": "PRIVATE-thought"}],
                "toolItems": [{"toolName": "PRIVATE-tool", "input": "PRIVATE-args", "result": "PRIVATE-result"}],
                "textItems": [
                    {"content": "<think>PRIVATE-reasoning</think>visible-answer"},
                    {"content": "PRIVATE-child", "isSubagentItem": true},
                    {"content": "PRIVATE-task", "parentTaskToolId": "task"},
                    {"content": "PRIVATE-worker-output", "subagentSessionId": "child"}
                ]
            }]
        }),
    );
    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 1);
    assert_eq!(f.sweep(&model, NOW).await.completed, 0);
    let calls = model.inputs.lock().unwrap();
    assert_eq!(calls.len(), 1);
    let (system, transcript) = &calls[0];
    assert!(!system.contains("PRIVATE"));
    assert!(!transcript.contains("PRIVATE"));
    for visible in ["visible-user", "visible-again", "visible-answer"] {
        assert!(transcript.contains(visible), "missing {visible}");
    }
    let state = f.state();
    assert_eq!(state["sessions"].as_object().unwrap().len(), 1);
    assert_eq!(state["sessions"]["ordinary"]["lastDigestedTurnIndex"], 0);
}

#[tokio::test]
async fn failed_model_and_invalid_payloads_back_off_without_consuming_input() {
    let f = Sandbox::new();
    f.session("retry", HOUR, json!({}));
    f.turn("retry", 4, "already-consumed", "");
    f.turn("retry", 5, "still-unread", "");
    let previous = NOW - 2 * HOUR;
    f.seed_state(&json!({"sessions": {"retry": {
        "lastDigestedTurnIndex": 4, "lastDigestedAtMs": previous
    }}}));
    let mut now = NOW;
    let mut expected = None;
    for (answer, stage) in [
        (None, "model"),
        (Some("{malformed}"), "model JSON"),
        (Some("{}"), "model JSON"),
    ] {
        let model = RecordingModel {
            answer: answer.map(str::to_owned),
            inputs: Mutex::default(),
        };
        let report = f.sweep(&model, now).await;
        assert_eq!((report.completed, report.written), (0, 0));
        assert_eq!(report.failures, [("retry".to_owned(), stage)]);
        let checkpoint = &f.state()["sessions"]["retry"];
        assert_eq!(checkpoint["lastDigestedTurnIndex"], 4);
        assert_eq!(checkpoint["lastDigestedAtMs"], previous);
        assert_eq!(checkpoint["lastFailedAtMs"], now);
        now += 15 * MINUTE;
        let skipped = f.sweep(&model, now - 1).await;
        assert_eq!(skipped.completed, 0);
        assert!(skipped.failures.is_empty());
        let calls = model.transcripts();
        assert_eq!(calls.len(), 1, "no second model call during backoff");
        assert!(calls[0].contains("still-unread"));
        assert!(!calls[0].contains("already-consumed"));
        assert_eq!(calls, *expected.get_or_insert_with(|| calls.clone()));
    }
    let model = RecordingModel::new(NO_FACTS);
    let ok = f.sweep(&model, now).await;
    assert!(ok.failures.is_empty());
    assert_eq!(ok.completed, 1);
    assert_eq!(model.transcripts(), expected.unwrap());
    let checkpoint = &f.state()["sessions"]["retry"];
    assert_eq!(checkpoint["lastDigestedTurnIndex"], 5);
    assert_eq!(checkpoint["lastDigestedAtMs"], now);
    assert!(checkpoint["lastFailedAtMs"].is_null());
}

#[tokio::test]
async fn partial_markdown_write_is_replayed_without_duplicating_the_successful_fact() {
    let f = Sandbox::new();
    f.session("io", HOUR, json!({}));
    f.seed_state(&json!({"sessions": {"io": {"lastDigestedTurnIndex": 0}}}));
    f.turn("io", 1, "uncheckpointed turn", "");
    let payload = json!({"memories":[
        {"text":"Prefer concise summaries in the morning.", "scope":"global"},
        {"text":"Use the project staging pipeline for previews.", "scope":"project"}
    ]})
    .to_string();
    // A regular file in the way works even as root and on Windows (unlike chmod).
    let blocked = f.ws.roots.project_root.as_ref().unwrap();
    fs::write(blocked, b"not a memory directory").unwrap();
    let model = RecordingModel::new(&payload);
    let failed = f.sweep(&model, NOW).await;
    assert_eq!(failed.completed, 0);
    assert_eq!(failed.failures, [("io".to_owned(), "persist memories")]);
    assert_eq!(f.state()["sessions"]["io"]["lastDigestedTurnIndex"], 0);
    let store = MarkdownStore::new(f.ws.roots.clone());
    let global = store.scan(&[MemoryScope::Global]).unwrap();
    assert_eq!(global.entries.len(), 1);
    fs::remove_file(blocked).unwrap();
    let retry = f.sweep(&model, NOW + 15 * MINUTE).await;
    assert!(retry.failures.is_empty());
    assert_eq!((retry.completed, retry.written), (1, 1));
    let calls = model.transcripts();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0], calls[1]);
    let after = store.scan_all().unwrap();
    assert_eq!(after.entries.len(), 2);
    assert!(after.find(&global.entries[0].entry.id).is_some());
    assert_eq!(after.for_scope(MemoryScope::Project).count(), 1);
    assert_eq!(f.state()["sessions"]["io"]["lastDigestedTurnIndex"], 1);
}

#[tokio::test]
async fn failed_checkpoint_after_markdown_write_is_not_reported_as_consumed() {
    struct BlockCheckpoint {
        path: PathBuf,
        model: RecordingModel,
    }
    #[async_trait]
    impl DigestModel for BlockCheckpoint {
        async fn complete(&self, system: &str, transcript: &str) -> MemoryResult<String> {
            // Preserve the discovery watermark but block just the checkpoint
            // destination, not the Markdown store.
            fs::rename(&self.path, self.path.with_extension("previous")).unwrap();
            fs::create_dir(&self.path).unwrap();
            self.model.complete(system, transcript).await
        }
    }

    let f = Sandbox::new();
    f.session("checkpoint", HOUR, json!({}));
    f.turn("checkpoint", 0, "Keep the report format.", "");
    let blocked = BlockCheckpoint {
        path: f.cursor_file(),
        model: RecordingModel::new(
            r#"{"memories":[{"text":"Use a compact weekly report format."}]}"#,
        ),
    };
    let ws = std::slice::from_ref(&f.ws);
    assert!(run_digest_sweep(&f.global, ws, &blocked, NOW)
        .await
        .is_err());
    let store = MarkdownStore::new(f.ws.roots.clone());
    let before = store.scan_all().unwrap();
    assert_eq!(
        before.entries.len(),
        1,
        "fact already durable before checkpoint"
    );
    fs::remove_dir(&blocked.path).unwrap();
    fs::rename(blocked.path.with_extension("previous"), &blocked.path).unwrap();
    assert!(f.state()["sessions"]["checkpoint"]["lastDigestedTurnIndex"].is_null());
    let retry = f.sweep(&blocked.model, NOW + 1).await;
    assert!(retry.failures.is_empty());
    assert_eq!((retry.completed, retry.written), (1, 0));
    let calls = blocked.model.transcripts();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0], calls[1]);
    let after = store.scan_all().unwrap();
    assert_eq!(after.entries.len(), 1);
    assert_eq!(after.entries[0].entry, before.entries[0].entry);
    assert_eq!(
        f.state()["sessions"]["checkpoint"]["lastDigestedTurnIndex"],
        0
    );
}

#[tokio::test]
async fn digest_similarity_threshold_is_inclusive_and_scoped() {
    let f = Sandbox::new();
    f.session("similar", HOUR, json!({}));
    f.turn("similar", 0, "Release criteria confirmed.", "");
    let common = "Project release reviews require signed artifacts reproducible builds documented migrations independent approvals staging verification and rollback notes";
    let original = format!("{common} for backend changes");
    let near = format!("{common} before production deployment");
    let below = near.replace("signed", "audited");
    // 17 of 20 distinct tokens shared, then 16 of 20. Neither is an exact
    // duplicate. This also separates the digest cutoff from consolidation's.
    assert_eq!(text_similarity(&original, &near), 0.85);
    assert!(text_similarity(&original, &below) < 0.85);
    let store = MarkdownStore::new(f.ws.roots.clone());
    store
        .remember(&MemoryRememberRequest {
            scope: Some(MemoryScope::Project),
            text: original.clone(),
            ..Default::default()
        })
        .unwrap();
    let output = json!({"memories": [
        {"text": near, "scope": "project"},
        {"text": near, "scope": "global"},
        {"text": below, "scope": "project"}
    ]});
    let report = f
        .sweep(&RecordingModel::new(&output.to_string()), NOW)
        .await;
    assert_eq!((report.completed, report.written), (1, 2));
    let scan = store.scan_all().unwrap();
    assert_eq!(scan.entries.len(), 3);
    assert_eq!(
        scan.for_scope(MemoryScope::Global)
            .next()
            .unwrap()
            .entry
            .text,
        near
    );
    let project: Vec<_> = scan
        .for_scope(MemoryScope::Project)
        .map(|e| e.entry.text.as_str())
        .collect();
    assert!(project.contains(&original.as_str()));
    assert!(project.contains(&below.as_str()));
    assert!(!project.contains(&near.as_str()));
}

#[tokio::test]
async fn facts_and_tags_are_filtered_and_the_model_cannot_choose_another_local_scope() {
    for owner in [MemoryScope::Assistant, MemoryScope::Project] {
        let mut f = Sandbox::new();
        f.ws.default_scope = owner;
        f.ws.roots =
            f.ws.roots
                .clone()
                .with_assistant(f.global.global_root.with_file_name("assistant"))
                .with_session(f.global.global_root.join("sessions/active"));
        f.session("filtered", HOUR, json!({}));
        f.turn("filtered", 0, "Remember the project conventions.", "");
        let other = if owner == MemoryScope::Assistant {
            "project"
        } else {
            "assistant"
        };
        let output = json!({"memories":[
            {"text":"Never publish this password = PRIVATE-fact", "scope":"global"},
            {"text":"Prefer release notes in plain text.", "scope":other, "tags":[" MixEd ", "password=PRIVATE-tag"]},
            {"text":"Archive weekly reports every Friday.", "scope":"session"}
        ]});
        let report = f
            .sweep(&RecordingModel::new(&output.to_string()), NOW)
            .await;
        assert_eq!((report.completed, report.written), (1, 2));
        let scan = MarkdownStore::new(f.ws.roots.clone()).scan_all().unwrap();
        assert_eq!(scan.entries.len(), 2);
        assert!(scan.entries.iter().all(|e| e.entry.scope == owner));
        let preference = scan
            .entries
            .iter()
            .find(|e| e.entry.text == "Prefer release notes in plain text.")
            .unwrap();
        assert!(preference.entry.tags.iter().any(|tag| tag == "mixed"));
        assert!(preference.entry.tags.iter().any(|tag| tag == "auto-digest"));
        for e in &scan.entries {
            assert!(!fs::read_to_string(&e.file)
                .unwrap()
                .to_lowercase()
                .contains("private-"));
        }
        assert!(!f.ws.roots.session_root.as_ref().unwrap().exists());
    }
}

#[tokio::test]
async fn six_hour_sweep_really_merges_markdown_and_preserves_digest_state() {
    if !crate::SnapshotRepo::git_available().await {
        return; // The real consolidation path takes a local Git snapshot.
    }
    let mut f = Sandbox::new();
    let assistant = f.global.global_root.with_file_name("persona-only");
    fs::create_dir_all(&assistant).unwrap();
    fs::write(assistant.join("SOUL.md"), "- Use a compact display.\n").unwrap();
    f.ws.roots = f.ws.roots.clone().with_assistant(&assistant);
    let store = MarkdownStore::new(f.ws.roots.clone());
    let project = f.ws.roots.project_root.as_ref().unwrap();
    let scope = MemoryScope::Project;
    let request = MemoryRememberRequest {
        text: "Release builds always include the checked lockfile.".into(),
        scope: Some(scope),
        durability: Some(MemoryDurability::Episodic),
        topic: Some("release".into()),
        ..Default::default()
    };
    let pinned = store
        .remember(&MemoryRememberRequest {
            pinned: true,
            ..request.clone()
        })
        .unwrap();
    let duplicate = store.remember(&request).unwrap();
    let evergreen = store
        .remember(&MemoryRememberRequest {
            durability: Some(MemoryDurability::Evergreen),
            ..request.clone()
        })
        .unwrap();
    let old = store
        .remember(&MemoryRememberRequest {
            text: "Formerly releases used an unlocked build.".into(),
            ..request.clone()
        })
        .unwrap();
    let history = store.mark_superseded(&old.id, &pinned.id).unwrap();
    assert!(
        !project.join("MEMORY.md").exists(),
        "this scope has only topic Markdown"
    );

    let global_request = MemoryRememberRequest {
        text: "Summaries should use short numbered paragraphs.".into(),
        scope: Some(MemoryScope::Global),
        durability: Some(MemoryDurability::Evergreen),
        ..Default::default()
    };
    store.remember(&global_request).unwrap();
    store.remember(&global_request).unwrap();
    let last = NOW - 6 * HOUR;
    let seed = json!({
        "sessions": {"ongoing": {"lastDigestedTurnIndex": 8, "lastDigestedAtMs": NOW - HOUR,
                                 "lastFailedAtMs": NOW - MINUTE, "opaque": [2, 5]}},
        "lastConsolidationAtMs": last, "future": {"key": 17}
    });
    f.seed_state(&seed);
    let workspaces = std::slice::from_ref(&f.ws);
    assert_eq!(
        run_consolidation_if_due(&f.global, workspaces, NOW - 1)
            .await
            .unwrap(),
        0
    );
    assert_eq!(f.state(), seed);
    assert_eq!(store.scan(&[scope]).unwrap().active().count(), 3);
    assert!(!project.join(".git").exists());

    assert_eq!(
        run_consolidation_if_due(&f.global, workspaces, NOW)
            .await
            .unwrap(),
        2
    );
    let after = store.scan(&[scope]).unwrap();
    assert_eq!(after.entries.len(), 4, "merge must not erase history");
    assert_eq!(after.active().count(), 2);
    assert_eq!(after.find(&pinned.id).unwrap().entry, pinned);
    assert_eq!(after.find(&evergreen.id).unwrap().entry, evergreen);
    assert_eq!(after.find(&history.id).unwrap().entry, history);
    let loser = &after.find(&duplicate.id).unwrap().entry;
    assert_eq!(loser.superseded_by.as_deref(), Some(pinned.id.as_str()));
    assert_eq!(loser.text, duplicate.text);
    assert_eq!(
        store.scan(&[MemoryScope::Global]).unwrap().active().count(),
        1
    );
    assert!(crate::SnapshotRepo::new(project.clone())
        .has_commits()
        .await
        .unwrap());
    // Opening an entire workspace instead of just the eligible scope would
    // materialize a topics directory here; visiting it would also import SOUL.
    assert_eq!(fs::read_dir(&assistant).unwrap().count(), 1);
    assert!(assistant.join("SOUL.md").is_file());
    let mut expected = seed;
    expected["lastConsolidationAtMs"] = json!(NOW);
    assert_eq!(f.state(), expected);

    store.remember(&request).unwrap(); // there is real work for the *next* sweep
    assert_eq!(
        run_consolidation_if_due(&f.global, workspaces, NOW + 1)
            .await
            .unwrap(),
        0
    );
    assert_eq!(store.scan(&[scope]).unwrap().active().count(), 3);
    assert_eq!(f.state(), expected);

    // On the next interval the same previously empty persona is now eligible.
    // Use its real (cross-project) assistant root, not an id-derived path.
    let persona = MemoryRememberRequest {
        text: "The assistant sorts reference notes by subject.".into(),
        scope: Some(MemoryScope::Assistant),
        ..Default::default()
    };
    let keeper = store
        .remember(&MemoryRememberRequest {
            pinned: true,
            ..persona.clone()
        })
        .unwrap();
    let redundant = store.remember(&persona).unwrap();
    assert_eq!(
        run_consolidation_if_due(&f.global, workspaces, NOW + 6 * HOUR)
            .await
            .unwrap(),
        2 // the new project duplicate plus the assistant scope; global is unchanged
    );
    let assistant_scan = store.scan(&[MemoryScope::Assistant]).unwrap();
    assert_eq!(assistant_scan.find(&keeper.id).unwrap().entry, keeper);
    assert_eq!(
        assistant_scan
            .find(&redundant.id)
            .unwrap()
            .entry
            .superseded_by
            .as_deref(),
        Some(keeper.id.as_str())
    );
    assert!(assistant.join("MEMORY.md").is_file());
}

#[tokio::test]
async fn empty_and_non_memory_scopes_do_not_get_initialized_by_a_due_sweep() {
    let mut f = Sandbox::new();
    let assistant = f.global.global_root.with_file_name("empty-assistant");
    fs::create_dir_all(assistant.join("topics")).unwrap();
    fs::write(assistant.join("topics/notes.txt"), "not memory").unwrap();
    f.ws.roots = f.ws.roots.clone().with_assistant(&assistant);
    // An import source alone does not qualify a project for maintenance.
    fs::write(
        f.ws.roots.project_agents_file().unwrap(),
        "- Keep changes small.",
    )
    .unwrap();
    assert_eq!(
        run_consolidation_if_due(&f.global, std::slice::from_ref(&f.ws), NOW)
            .await
            .unwrap(),
        0
    );
    assert_eq!(f.state()["lastConsolidationAtMs"], NOW);
    assert!(!f.global.index_db.exists());
    assert!(!f.global.global_root.join("topics").exists());
    assert!(!f.ws.roots.project_root.as_ref().unwrap().exists());
    assert_eq!(fs::read_dir(&assistant).unwrap().count(), 1);
    assert_eq!(
        fs::read_to_string(assistant.join("topics/notes.txt")).unwrap(),
        "not memory"
    );
}

// Change just the sandbox directory mtime; no sleeps or assumptions about
// ordering of create_dir calls. Windows needs a directory attribute handle.
fn set_dir_mtime(path: &Path, when: SystemTime) {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.access_mode(0x100).custom_flags(0x0200_0000); // WRITE_ATTRIBUTES | BACKUP_SEMANTICS
    }
    opts.open(path).unwrap().set_modified(when).unwrap();
}

#[test]
fn cleanup_removes_only_stale_empty_session_layouts() {
    let f = Sandbox::new();
    let sessions = f.global.global_root.join("sessions");
    for layout in [
        "new",
        "old",
        "old-topics/topics",
        "fresh-topics/topics",
        "new-parent/topics",
        "nested/topics/deeper",
        "unknown",
        "markdown",
        "topic-md/topics",
    ] {
        fs::create_dir_all(sessions.join(layout)).unwrap();
    }
    let files = [
        ("unknown/data.bin", "user data"),
        ("markdown/MEMORY.md", "# Saved"),
        ("topic-md/topics/saved.md", "# Topic"),
    ];
    for (path, content) in files {
        fs::write(sessions.join(path), content).unwrap();
    }
    let now = SystemTime::now();
    let stale = now - Duration::from_secs(60 * 60);
    for layout in [
        "old",
        "old-topics",
        "old-topics/topics",
        "fresh-topics",
        "new-parent/topics",
        "nested",
        "nested/topics",
        "nested/topics/deeper",
        "unknown",
        "markdown",
        "topic-md",
        "topic-md/topics",
    ] {
        set_dir_mtime(&sessions.join(layout), stale);
    }
    assert_eq!(cleanup_empty_session_dirs(&f.global, now).unwrap(), 2);
    assert!(!sessions.join("old").exists());
    assert!(!sessions.join("old-topics").exists());
    for layout in [
        "new",
        "fresh-topics/topics",
        "new-parent/topics",
        "nested/topics/deeper",
    ] {
        assert!(
            sessions.join(layout).is_dir(),
            "unexpected cleanup of {layout}"
        );
    }
    for (path, content) in files {
        assert_eq!(fs::read_to_string(sessions.join(path)).unwrap(), content);
    }
    assert_eq!(cleanup_empty_session_dirs(&f.global, now).unwrap(), 0);
}

#[cfg(any(unix, windows))]
#[test]
fn cleanup_does_not_follow_session_or_topics_directory_links() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink as link_dir;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as link_dir;

    let f = Sandbox::new();
    let sessions = f.global.global_root.join("sessions");
    // Both ends of every link are owned by the same TempDir. A buggy traversal
    // would have removable, stale contents to act on, not just a nonempty guard.
    let outside = f.global.global_root.with_file_name("outside-sessions");
    fs::create_dir_all(outside.join("topics")).unwrap();
    fs::create_dir_all(sessions.join("linked-topics")).unwrap();
    let session_link = sessions.join("linked-session");
    let topic_link = sessions.join("linked-topics/topics");
    let result = link_dir(&outside, &session_link);
    #[cfg(windows)]
    if matches!(&result, Err(e) if e.raw_os_error() == Some(1314)) {
        return; // Symlink privilege not granted on this host.
    }
    result.unwrap();
    link_dir(outside.join("topics"), &topic_link).unwrap();
    let now = SystemTime::now() + Duration::from_secs(60 * 60);
    assert_eq!(cleanup_empty_session_dirs(&f.global, now).unwrap(), 0);
    for link in [&session_link, &topic_link] {
        assert!(fs::symlink_metadata(link).unwrap().file_type().is_symlink());
    }
    assert!(outside.join("topics").is_dir());
}

// Delegation downgrades: user main sessions must digest strictly before the
// high-frequency `flint-delegation-*` child sessions, which run under a
// per-sweep quota whenever a user session is still pending.
#[tokio::test]
async fn user_sessions_outrank_an_older_delegation_backlog() {
    let f = Sandbox::new();
    // Delegated children are older and never digested: the legacy cursor-age
    // order would have picked both of them before either user session.
    f.session("flint-delegation-dlg_1", 6 * HOUR, json!({}));
    f.session("flint-delegation-dlg_2", 5 * HOUR, json!({}));
    f.session("user-a", 4 * HOUR, json!({}));
    f.session("user-b", 3 * HOUR, json!({}));
    for id in [
        "flint-delegation-dlg_1",
        "flint-delegation-dlg_2",
        "user-a",
        "user-b",
    ] {
        f.turn(id, 0, "distinct user dialogue", "distinct assistant reply");
    }
    let report = f.sweep(&RecordingModel::new(NO_FACTS), NOW).await;
    assert_eq!(report.completed, 2, "one tick digests two user sessions");
    let state = f.state();
    let done = |id: &str| state["sessions"][id]["lastDigestedTurnIndex"].as_u64();
    assert_eq!(done("user-a"), Some(0));
    assert_eq!(done("user-b"), Some(0));
    assert_eq!(done("flint-delegation-dlg_1"), None);
    assert_eq!(done("flint-delegation-dlg_2"), None);
}

#[tokio::test]
async fn delegation_sessions_share_one_slot_while_a_user_backlog_is_pending() {
    let f = Sandbox::new();
    f.session("user-a", 4 * HOUR, json!({}));
    f.session("flint-delegation-dlg_1", 6 * HOUR, json!({}));
    f.session("flint-delegation-dlg_2", 5 * HOUR, json!({}));
    for id in ["user-a", "flint-delegation-dlg_1", "flint-delegation-dlg_2"] {
        f.turn(id, 0, "distinct user dialogue", "distinct assistant reply");
    }
    let report = f.sweep(&RecordingModel::new(NO_FACTS), NOW).await;
    assert_eq!(report.completed, 2, "user session plus exactly one delegation");
    let state = f.state();
    let done = |id: &str| state["sessions"][id]["lastDigestedTurnIndex"].as_u64();
    assert_eq!(done("user-a"), Some(0));
    assert_eq!(
        ["flint-delegation-dlg_1", "flint-delegation-dlg_2"]
            .iter()
            .filter(|id| done(id).is_some())
            .count(),
        1
    );
    // The user backlog is gone, so the next sweep drains the remaining child.
    let report = f.sweep(&RecordingModel::new(NO_FACTS), NOW).await;
    assert_eq!(report.completed, 1);
    let state = f.state();
    assert_eq!(
        ["flint-delegation-dlg_1", "flint-delegation-dlg_2"]
            .iter()
            .filter(|id| state["sessions"][id]["lastDigestedTurnIndex"]
                .as_u64()
                .is_some())
            .count(),
        2
    );
}

#[tokio::test]
async fn delegation_backlog_drains_when_no_user_session_is_pending() {
    let f = Sandbox::new();
    f.session("flint-delegation-dlg_1", 6 * HOUR, json!({}));
    f.session("flint-delegation-dlg_2", 5 * HOUR, json!({}));
    for id in ["flint-delegation-dlg_1", "flint-delegation-dlg_2"] {
        f.turn(id, 0, "distinct user dialogue", "distinct assistant reply");
    }
    let report = f.sweep(&RecordingModel::new(NO_FACTS), NOW).await;
    assert_eq!(report.completed, 2, "no user backlog widens the quota");
    let state = f.state();
    assert_eq!(
        state["sessions"]["flint-delegation-dlg_1"]["lastDigestedTurnIndex"],
        0
    );
    assert_eq!(
        state["sessions"]["flint-delegation-dlg_2"]["lastDigestedTurnIndex"],
        0
    );
}

#[tokio::test]
async fn terminal_non_completed_turns_advance_cursor_without_model_call_and_clear_pending() {
    let f = Sandbox::new();
    for (id, status) in [
        ("flint-delegation-dlg_cancelled", "cancelled"),
        ("flint-delegation-dlg_failed", "failed"),
        ("user-interrupted", "interrupted"),
    ] {
        f.session(id, HOUR, json!({"lastTurn": {"status": status}}));
        write_json(
            &f.turn_path(id, 0),
            &json!({
                "sessionId": id, "turnIndex": 0, "status": status,
                "userMessage": {"content": "should never reach model"},
                "modelRounds": [{"textItems": [{"content": "aborted output"}]}]
            }),
        );
    }
    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 3, "all three dead sessions clear in one tick");
    assert!(
        model.transcripts().is_empty(),
        "skipped terminal turns must not invoke the model"
    );
    let state = f.state();
    for id in [
        "flint-delegation-dlg_cancelled",
        "flint-delegation-dlg_failed",
        "user-interrupted",
    ] {
        assert_eq!(state["sessions"][id]["lastDigestedTurnIndex"], 0);
        assert!(
            state["sessions"][id].get("pendingThroughTurnIndex").is_none(),
            "{id} must not stay wedged in pending"
        );
    }
    // Second sweep is completely idle.
    assert_eq!(f.sweep(&model, NOW).await.completed, 0);
}

#[tokio::test]
async fn stale_inprogress_zombie_turn_advances_cursor_without_blocking_later_turns() {
    let f = Sandbox::new();
    // Case 1: turn 0 stuck inprogress, turn 1 already completed -> skip turn 0, digest turn 1.
    f.session("flint-delegation-dlg_with_later", 10 * MINUTE, json!({}));
    write_json(
        &f.turn_path("flint-delegation-dlg_with_later", 0),
        &json!({
            "sessionId": "flint-delegation-dlg_with_later", "turnIndex": 0, "status": "inprogress",
            "userMessage": {"content": "zombie-turn-0"},
            "modelRounds": []
        }),
    );
    f.turn(
        "flint-delegation-dlg_with_later",
        1,
        "valid-turn-1",
        "completed-reply",
    );

    // Case 2: only turn 0 stuck inprogress, session idle >= 1h with terminal metadata -> skip.
    f.session(
        "flint-delegation-dlg_stale_only",
        2 * HOUR,
        json!({"lastTurn": {"status": "interrupted"}}),
    );
    write_json(
        &f.turn_path("flint-delegation-dlg_stale_only", 0),
        &json!({
            "sessionId": "flint-delegation-dlg_stale_only", "turnIndex": 0, "status": "inprogress",
            "userMessage": {"content": "stale-zombie-only"},
            "modelRounds": []
        }),
    );

    // Case 3: only turn 0 inprogress, idle only 10m -> still wait (do not advance prematurely).
    f.session("user-fresh-inprogress", 10 * MINUTE, json!({}));
    write_json(
        &f.turn_path("user-fresh-inprogress", 0),
        &json!({
            "sessionId": "user-fresh-inprogress", "turnIndex": 0, "status": "inprogress",
            "userMessage": {"content": "fresh-live-turn"},
            "modelRounds": []
        }),
    );

    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 2);
    let calls = model.transcripts();
    assert_eq!(calls.len(), 1);
    assert!(calls[0].contains("valid-turn-1"));
    assert!(!calls[0].contains("zombie-turn-0"));
    assert!(!calls[0].contains("stale-zombie-only"));

    let state = f.state();
    assert_eq!(
        state["sessions"]["flint-delegation-dlg_with_later"]["lastDigestedTurnIndex"],
        1
    );
    assert_eq!(
        state["sessions"]["flint-delegation-dlg_stale_only"]["lastDigestedTurnIndex"],
        0
    );
    assert!(
        state["sessions"]["flint-delegation-dlg_stale_only"]
            .get("pendingThroughTurnIndex")
            .is_none()
    );
    assert!(
        state["sessions"]["user-fresh-inprogress"]["lastDigestedTurnIndex"].is_null()
    );
}

#[tokio::test]
async fn noop_cursor_advances_do_not_consume_llm_tick_budget() {
    let f = Sandbox::new();
    // 5 dead cancelled user sessions (older) + 2 real user sessions (newer).
    for i in 0..5 {
        let id = format!("user-dead-{i}");
        f.session(&id, (10 + i as u64) * HOUR, json!({"lastTurn": {"status": "cancelled"}}));
        write_json(
            &f.turn_path(&id, 0),
            &json!({
                "sessionId": id, "turnIndex": 0, "status": "cancelled",
                "userMessage": {"content": "cancelled"}, "modelRounds": []
            }),
        );
    }
    for id in ["user-live-1", "user-live-2"] {
        f.session(id, HOUR, json!({}));
        f.turn(id, 0, &format!("real-{id}"), "real-reply");
    }
    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 7, "5 no-ops + 2 LLM sessions in one tick");
    assert_eq!(model.transcripts().len(), 2);
}

#[tokio::test]
async fn excluded_or_missing_metadata_session_clears_orphan_pending_watermark() {
    let f = Sandbox::new();
    // A session directory whose metadata.json disappeared after being pinned as pending.
    fs::create_dir_all(f.ws.sessions_dir.join("orphan-missing-meta/turns")).unwrap();
    // A session later marked memoryMode=disabled.
    f.session("opted-out", HOUR, json!({"memoryMode": "disabled"}));
    f.turn("opted-out", 0, "private", "");
    // A busy session currently running a turn must KEEP its pending watermark.
    f.session("still-busy", HOUR, json!({"lastTurn": {"status": "inprogress"}}));
    f.turn("still-busy", 0, "earlier", "");

    f.seed_state(&json!({
        "sessions": {
            "orphan-missing-meta": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 1, "lastDigestedAtMs": 0},
            "opted-out": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 0, "lastDigestedAtMs": 0},
            "still-busy": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 0, "lastDigestedAtMs": 0},
            "offline-workspace-session": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 3, "lastDigestedAtMs": 0}
        }
    }));

    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 0);
    let state = f.state();
    assert!(state["sessions"]["orphan-missing-meta"].get("pendingThroughTurnIndex").is_none());
    assert!(state["sessions"]["opted-out"].get("pendingThroughTurnIndex").is_none());
    assert_eq!(state["sessions"]["still-busy"]["pendingThroughTurnIndex"], 0);
    assert_eq!(state["sessions"]["offline-workspace-session"]["pendingThroughTurnIndex"], 3);
}

#[tokio::test]
async fn run_embedding_backfill_embeds_digested_entries_without_git_consolidation_and_skips_empty_scopes() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let f = Sandbox::new();
    // Disabled cloud embeddings -> zero side effects, no index_db created.
    assert_eq!(
        run_embedding_backfill(&f.global, std::slice::from_ref(&f.ws), 64)
            .await
            .unwrap(),
        0
    );
    assert!(!f.global.index_db.exists());

    // Start a tiny loopback OpenAI-compatible embeddings stub.
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let server = std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut sock = stream.unwrap();
            if done.load(Ordering::Acquire) {
                break;
            }
            let mut reader = BufReader::new(&sock);
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line.trim().is_empty() {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
            }
            let mut body = vec![0u8; len];
            reader.read_exact(&mut body).unwrap();
            let req: Value = serde_json::from_slice(&body).unwrap();
            let n = req["input"].as_array().unwrap().len();
            let data: Vec<Value> = (0..n).map(|i| json!({"index": i, "embedding": [1.0, 0.0]})).collect();
            let resp = json!({"data": data}).to_string();
            write!(
                sock,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            )
            .unwrap();
        }
    });

    // Enable cloud embedding in config.json pointing to loopback stub.
    fs::create_dir_all(f.global.config_file.parent().unwrap()).unwrap();
    write_json(
        &f.global.config_file,
        &json!({
            "cloud_embedding": {
                "enabled": true,
                "endpoint": format!("http://{addr}/v1"),
                "model": "fixture-embed",
                "batch_size": 8,
                "timeout_ms": 5000
            }
        }),
    );

    // Digest a session -> writes facts directly to Markdown without Git consolidation.
    f.session("digest-me", HOUR, json!({}));
    f.turn("digest-me", 0, "Prefer rustfmt defaults.", "Understood.");
    let model = RecordingModel::new(
        r#"{"memories":[{"text":"Always format Rust code using rustfmt defaults.","scope":"project"}]}"#,
    );
    let digest = f.sweep(&model, NOW).await;
    assert_eq!(digest.written, 1);
    assert!(
        !f.ws.roots.project_root.as_ref().unwrap().join(".git").exists(),
        "no Git consolidation has run"
    );

    // Independent backfill indexes and embeds the freshly digested entry immediately.
    let embedded = run_embedding_backfill(&f.global, std::slice::from_ref(&f.ws), 64)
        .await
        .unwrap();
    assert_eq!(embedded, 1);
    assert!(
        !f.ws.roots.project_root.as_ref().unwrap().join(".git").exists(),
        "embedding backfill must not require or initialize Git snapshots"
    );
    // Second run is a no-op because the vector is already fresh.
    assert_eq!(
        run_embedding_backfill(&f.global, std::slice::from_ref(&f.ws), 64)
            .await
            .unwrap(),
        0
    );

    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect(addr);
    let _ = server.join();
}

#[tokio::test]
async fn stale_inprogress_requires_explicit_non_terminal_status_and_terminal_last_turn() {
    let f = Sandbox::new();
    // 1) Missing `lastTurn` in metadata + `inprogress` turn idle 2h -> must NOT skip.
    let no_last_turn = f.ws.sessions_dir.join("missing-last-turn");
    fs::create_dir_all(no_last_turn.join("turns")).unwrap();
    write_json(
        &no_last_turn.join("metadata.json"),
        &json!({
            "sessionId": "missing-last-turn",
            "lastActiveAt": NOW - 2 * HOUR
        }),
    );
    write_json(
        &f.turn_path("missing-last-turn", 0),
        &json!({
            "sessionId": "missing-last-turn", "turnIndex": 0, "status": "inprogress",
            "userMessage": {"content": "ambiguous-turn"}, "modelRounds": []
        }),
    );

    // 2) Unknown future status ("done") with terminal metadata idle 2h -> fail-safe, must NOT skip.
    f.session("unknown-future-status", 2 * HOUR, json!({"lastTurn": {"status": "completed"}}));
    write_json(
        &f.turn_path("unknown-future-status", 0),
        &json!({
            "sessionId": "unknown-future-status", "turnIndex": 0, "status": "done",
            "userMessage": {"content": "future-schema-turn"}, "modelRounds": []
        }),
    );

    let model = RecordingModel::new(NO_FACTS);
    let report = f.sweep(&model, NOW).await;
    assert!(report.failures.is_empty());
    assert_eq!(report.completed, 0);
    assert!(model.transcripts().is_empty());
    let state = f.state();
    assert!(state["sessions"]["missing-last-turn"]["lastDigestedTurnIndex"].is_null());
    assert!(state["sessions"]["unknown-future-status"]["lastDigestedTurnIndex"].is_null());
}

#[tokio::test]
async fn transient_metadata_error_and_cross_bucket_busy_preserve_pending_watermark() {
    let f = Sandbox::new();
    // Half-written/corrupt metadata.json must be treated as TransientError, not Excluded.
    let half_written = f.ws.sessions_dir.join("transient-corrupt-meta");
    fs::create_dir_all(half_written.join("turns")).unwrap();
    fs::write(half_written.join("metadata.json"), b"{half-written").unwrap();

    // Cross-bucket scenario: same session id exists in bucket A as excluded/empty
    // and in bucket B as currently `Busy` (inprogress). `keep_pending` must win.
    let legacy_bucket = f.ws.sessions_dir.with_file_name("legacy-sessions");
    fs::create_dir_all(legacy_bucket.join("dual-bucket-busy/turns")).unwrap();
    write_json(
        &legacy_bucket.join("dual-bucket-busy/metadata.json"),
        &json!({"sessionId": "dual-bucket-busy", "lastActiveAt": NOW - HOUR, "memoryMode": "disabled"}),
    );
    f.session(
        "dual-bucket-busy",
        HOUR,
        json!({"lastTurn": {"status": "inprogress"}}),
    );
    f.turn("dual-bucket-busy", 0, "earlier", "reply");

    f.seed_state(&json!({
        "sessions": {
            "transient-corrupt-meta": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 2, "lastDigestedAtMs": 0},
            "dual-bucket-busy": {"lastDigestedTurnIndex": null, "pendingThroughTurnIndex": 1, "lastDigestedAtMs": 0}
        }
    }));

    let legacy_ws = MaintenanceWorkspace {
        sessions_dir: legacy_bucket,
        roots: f.ws.roots.clone(),
        default_scope: f.ws.default_scope,
    };
    let model = RecordingModel::new(NO_FACTS);
    let report = run_digest_sweep(&f.global, &[legacy_ws, f.ws.clone()], &model, NOW)
        .await
        .unwrap();
    assert!(report.failures.is_empty());
    let state = f.state();
    assert_eq!(state["sessions"]["transient-corrupt-meta"]["pendingThroughTurnIndex"], 2);
    assert_eq!(state["sessions"]["dual-bucket-busy"]["pendingThroughTurnIndex"], 1);
}

#[tokio::test]
async fn run_embedding_backfill_fairly_serves_project_under_heavy_global_backlog() {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;

    let f = Sandbox::new();
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let done = stop.clone();
    let seen_texts = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_clone = seen_texts.clone();
    let server = std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut sock = stream.unwrap();
            if done.load(Ordering::Acquire) {
                break;
            }
            let mut reader = BufReader::new(&sock);
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line.trim().is_empty() {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap();
                }
            }
            let mut body = vec![0u8; len];
            reader.read_exact(&mut body).unwrap();
            let req: Value = serde_json::from_slice(&body).unwrap();
            let inputs = req["input"].as_array().unwrap();
            let mut guard = seen_clone.lock().unwrap();
            for item in inputs {
                guard.push(item.as_str().unwrap().to_owned());
            }
            drop(guard);
            let data: Vec<Value> = (0..inputs.len())
                .map(|i| json!({"index": i, "embedding": [1.0, 0.0]}))
                .collect();
            let resp = json!({"data": data}).to_string();
            write!(
                sock,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                resp.len(),
                resp
            )
            .unwrap();
        }
    });

    fs::create_dir_all(f.global.config_file.parent().unwrap()).unwrap();
    write_json(
        &f.global.config_file,
        &json!({
            "cloud_embedding": {
                "enabled": true,
                "endpoint": format!("http://{addr}/v1"),
                "model": "fixture-embed",
                "batch_size": 4,
                "timeout_ms": 5000
            }
        }),
    );

    // Seed 8 global backlog entries + 2 fresh project entries, and run with max_entries = 6.
    // Fair two-pass allocation must embed BOTH project entries + 4 global entries in ONE tick
    // instead of letting global consume all 6 slots and starving project.
    let store = MarkdownStore::new(f.ws.roots.clone());
    for i in 0..8 {
        store
            .remember(&MemoryRememberRequest {
                text: format!("Global backlog memory entry number {i}."),
                scope: Some(MemoryScope::Global),
                ..Default::default()
            })
            .unwrap();
    }
    for i in 0..2 {
        store
            .remember(&MemoryRememberRequest {
                text: format!("Fresh project digested fact number {i}."),
                scope: Some(MemoryScope::Project),
                ..Default::default()
            })
            .unwrap();
    }

    let embedded = run_embedding_backfill(&f.global, std::slice::from_ref(&f.ws), 6)
        .await
        .unwrap();
    assert_eq!(embedded, 6);
    let texts = seen_texts.lock().unwrap().clone();
    let project_hits = texts
        .iter()
        .filter(|t| t.contains("Fresh project digested fact"))
        .count();
    let global_hits = texts
        .iter()
        .filter(|t| t.contains("Global backlog memory entry"))
        .count();
    assert_eq!(
        project_hits, 2,
        "project scope must not be starved by global backlog, got {texts:?}"
    );
    assert_eq!(
        global_hits, 4,
        "unused project floor budget should redistribute to global backlog, got {texts:?}"
    );

    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect(addr);
    let _ = server.join();
}
