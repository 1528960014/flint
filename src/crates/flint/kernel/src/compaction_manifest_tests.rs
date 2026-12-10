//! Rolling cuts against the real engine. The model always returns the same
//! uninformative summary: no fact in these assertions can come from its prose.

use super::*;
use crate::compaction::{
    BranchFacts, CheckOutcome, CompactionManifest, FactReceipt, FileVersion, Sourced, Todo,
    TodoStatus,
};
use crate::transcript::sha256_hex;
use std::collections::BTreeSet;

const SHARED: &str = "Never change the on-disk schema.";
const MAIN: &str = "Only edit the importer on the main branch.";
const SIDE: &str = "Only edit the exporter on the side branch.";
const FILE: &str = "src/schema.rs";
const CHECK: &str = "test-schema --offline";

fn wire(s: &mut KernelSession, turn: &str, item: Value, receipt: Option<FactReceipt>) -> EntryId {
    s.tree
        .append_wire_item_with_receipt(Some(turn.into()), s.config.provider, item, None, receipt)
        .unwrap()
}

// Distinct turn IDs, paired native messages, no network call for fixture fill.
fn dialogue(s: &mut KernelSession, phase: &str, rounds: usize) {
    for i in 0..rounds {
        let turn = format!("{phase}-round-{i}");
        wire(
            s,
            &turn,
            json!({"role":"user","content":format!("Review {turn}.")}),
            None,
        );
        wire(
            s,
            &turn,
            json!({"role":"assistant","content":format!("{turn}: {}", "Intermediate observation. ".repeat(18))}),
            None,
        );
    }
}

async fn constraint(s: &mut KernelSession, facts: &mut BranchFacts, text: &str) {
    assert!(matches!(
        s.submit_turn(text, vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let source = s.tree.active_branch().into_iter().rev().find(|e| matches!(
        &e.kind, SessionEntryKind::WireItem { wire, .. } if wire["role"] == "user" && wire["content"] == text
    )).expect("submitted native user entry");
    facts
        .hard_constraints
        .insert(text.into(), source.id.clone());
}

fn tool_result(
    s: &mut KernelSession,
    turn: &str,
    tool: &str,
    receipt: Option<FactReceipt>,
) -> EntryId {
    let call = format!("parked-tool-{turn}");
    wire(
        s,
        turn,
        json!({"role":"assistant","tool_calls":[{
            "id":call,"type":"function","function":{"name":tool,"arguments":"{}"}
        }]}),
        None,
    );
    // The receipt, not stdout (or requested tool arguments), is authoritative.
    wire(
        s,
        turn,
        json!({"role":"tool","tool_call_id":call,"content":format!("Reported SHA for {FILE}: {}", sha256_hex(b"unverified"))}),
        receipt,
    )
}

fn edit(s: &mut KernelSession, facts: &mut BranchFacts, turn: &str, old: &str, new: &str) {
    let value = FileVersion {
        before_sha: Some(sha256_hex(old.as_bytes())),
        after_sha: Some(sha256_hex(new.as_bytes())),
    };
    let source_entry_id = tool_result(
        s,
        turn,
        "Edit",
        Some(FactReceipt::Tool {
            changed_files: [(FILE.into(), value.clone())].into(),
            pending_items: None,
        }),
    );
    facts.changed_files.insert(
        FILE.into(),
        Sourced {
            source_entry_id,
            value,
        },
    );
}

fn todo_list(
    s: &mut KernelSession,
    facts: &mut BranchFacts,
    turn: &str,
    list: &[(&str, TodoStatus)],
) {
    let value: Vec<_> = list
        .iter()
        .map(|&(id, status)| Todo {
            id: id.into(),
            content: format!("Review {id}"),
            status,
        })
        .collect();
    let source_entry_id = tool_result(
        s,
        turn,
        "TodoWrite",
        Some(FactReceipt::Tool {
            changed_files: Default::default(),
            pending_items: Some(value.clone()),
        }),
    );
    facts.pending_items = Some(Sourced {
        source_entry_id,
        value,
    });
}

fn check(
    s: &mut KernelSession,
    facts: &mut BranchFacts,
    command: &str,
    generation: u64,
    code: i64,
) {
    let call = format!("parked-check-{command}-{generation}-{code}");
    let mut record = |phase: &str, data: Value| {
        let kind = SessionEntryKind::ExtensionState {
            extension_id: "flint.verify_loop".into(),
            payload: json!({"phase":phase,"tool":"ExecCommand","callId":call,"data":data}),
        };
        s.tree.append(Some(call.clone()), kind).unwrap()
    };
    record("intent", json!({"command":command}));
    let source_entry_id = record(
        "result",
        json!({
            "checkId":command,"generation":generation,"exitCode":code,"timedOut":false,
            "cancelled":false,"toolError":false,"outputRef":format!("tool-call:{call}")
        }),
    );
    if code == 0 {
        facts.failed_checks.remove(command);
    } else {
        facts.failed_checks.insert(
            command.into(),
            Sourced {
                source_entry_id,
                value: CheckOutcome {
                    generation,
                    exit_code: Some(code),
                    timed_out: false,
                    cancelled: false,
                    tool_error: false,
                },
            },
        );
    }
}

// Resolve the PUBLIC archive reference using only get/parent_id. Compare all
// recovered wire and verification records (not just endpoint existence) with
// the folded prefix of this branch, including the prior cut's retained tail.
fn assert_archive(tree: &SessionTree, lineage: &[EntryId]) {
    let branch = tree.active_branch();
    let mut cut_id = tree.active_leaf_id();
    let mut recovered = BTreeSet::new();
    let is_record = |k: &SessionEntryKind| {
        matches!(
            k,
            SessionEntryKind::WireItem { .. } | SessionEntryKind::ExtensionState { .. }
        )
    };
    for expected in lineage.iter().rev() {
        assert_eq!(cut_id, Some(expected.as_str()), "wrong preceding cut");
        let cut = tree.get(cut_id.unwrap()).unwrap();
        let SessionEntryKind::Compaction {
            archive_ref: Some(reference),
            ..
        } = &cut.kind
        else {
            panic!("missing archive_ref on {}", cut.id);
        };
        let range = &cut.compaction_manifest.as_ref().unwrap().archive_ref;
        let (after, through) = reference
            .strip_prefix("session.jsonl#")
            .unwrap()
            .split_once("..")
            .unwrap();
        assert_eq!(
            (after, through),
            (
                range.after_entry_id.as_str(),
                range.through_entry_id.as_str()
            )
        );
        assert!(branch
            .iter()
            .take_while(|e| e.id != cut.id)
            .any(|e| e.id == through));
        let mut cursor = through;
        while cursor != after {
            let e = tree.get(cursor).expect("unresolvable archived entry");
            if is_record(&e.kind) {
                assert!(
                    recovered.insert(e.id.clone()),
                    "archive ranges overlap at {}",
                    e.id
                );
            }
            cursor = e
                .parent_id
                .as_deref()
                .expect("archive start not on parent chain");
        }
        cut_id = range.previous_cut_entry_id.as_deref();
    }
    assert!(cut_id.is_none());
    let SessionEntryKind::Compaction {
        kept_from_entry_id, ..
    } = &branch.last().unwrap().kind
    else {
        panic!("expected an active cut");
    };
    let folded: BTreeSet<_> = branch
        .iter()
        .take_while(|e| Some(&e.id) != kept_from_entry_id.as_ref())
        .filter(|e| is_record(&e.kind))
        .map(|e| e.id.clone())
        .collect();
    assert_eq!(
        recovered, folded,
        "archive omitted records or crossed a branch/tail boundary"
    );
}

fn wire_cost(s: &KernelSession, items: &[Value]) -> u64 {
    estimate_context_tokens(
        &s.config,
        &s.effective_system_prompt(),
        &s.tools.wire_tool_specs(),
        items,
        None,
    )
}

fn assert_sources(tree: &SessionTree, facts: &BranchFacts) {
    // An ID in the manifest is not proof that the underlying source survived.
    for (quote, id) in &facts.hard_constraints {
        assert!(matches!(tree.get(id).unwrap().fact_receipt.as_deref(),
            Some(FactReceipt::User { hard_constraints, .. }) if hard_constraints.contains(quote)));
    }
    for (path, file) in &facts.changed_files {
        assert!(
            matches!(tree.get(&file.source_entry_id).unwrap().fact_receipt.as_deref(),
            Some(FactReceipt::Tool { changed_files, .. }) if changed_files.get(path) == Some(&file.value))
        );
    }
    if let Some(list) = &facts.pending_items {
        assert!(
            matches!(tree.get(&list.source_entry_id).unwrap().fact_receipt.as_deref(),
            Some(FactReceipt::Tool { pending_items: Some(items), .. }) if items == &list.value)
        );
    }
    for (command, failure) in &facts.failed_checks {
        assert!(matches!(&tree.get(&failure.source_entry_id).unwrap().kind,
            SessionEntryKind::ExtensionState { payload, .. } if payload["phase"] == "result"
                && payload["data"]["checkId"].as_str() == Some(command.as_str())
                && payload["data"]["exitCode"].as_i64() == failure.value.exit_code));
    }
}

fn assert_cut(s: &KernelSession, facts: &BranchFacts, lineage: &[EntryId]) {
    let leaf = s.tree.get(s.tree.active_leaf_id().unwrap()).unwrap();
    let manifest = leaf
        .compaction_manifest
        .as_deref()
        .expect("manifest on cut entry");
    assert_eq!(&manifest.facts, facts, "wrong value or originating entry");
    assert_sources(&s.tree, facts);
    assert_archive(&s.tree, lineage);
    let items = s.tree.active_wire_items(s.config.provider);
    assert_eq!(items[0]["role"], "user");
    let summary = items[0]["content"].as_str().unwrap();
    let json_start = summary.find('{').expect("projected manifest JSON");
    let on_wire: CompactionManifest = serde_json::from_str(&summary[json_start..]).unwrap();
    assert_eq!(&on_wire, manifest);
    let wire_text = serde_json::to_string(&items).unwrap();
    assert!(
        !wire_text.contains("parked-"),
        "archived call ID in active wire"
    );
    assert!(!wire_text.contains(&sha256_hex(b"unverified")));
    let SessionEntryKind::Compaction {
        receipt: Some(receipt),
        tokens_before,
        ..
    } = &leaf.kind
    else {
        panic!("missing committed token receipt");
    };
    let after = wire_cost(s, &items);
    assert_eq!(
        after, receipt.tokens_after,
        "receipt must price the manifest too"
    );
    assert_eq!(after, s.meta.last_context_tokens);
    assert!(after < *tokens_before);
}

async fn cut(s: &mut KernelSession, facts: &BranchFacts, lineage: &mut Vec<EntryId>) {
    let items = s.tree.active_wire_items(s.config.provider);
    let before = wire_cost(s, &items);
    // With a one-token tail budget, our final assistant reply is retained
    // verbatim; a trailing complete tool batch must instead be folded whole.
    let last = items.last().unwrap();
    let expected_tail = if last["role"] == "tool" {
        &[][..]
    } else {
        std::slice::from_ref(last)
    };
    assert!(s.compact_now(None, "manual").await.unwrap().1);
    lineage.push(s.tree.active_leaf_id().unwrap().into());
    assert_cut(s, facts, lineage);
    let active = s.tree.active_wire_items(s.config.provider);
    assert_eq!(&active[1..], expected_tail);
    assert!(
        wire_cost(s, &active) < before,
        "physical wire must shrink independent of provider usage calibration"
    );
}

fn reopen(s: KernelSession) -> KernelSession {
    let dir = s.session_dir.clone();
    let cfg = s.config.clone();
    drop(s);
    KernelSession::open(&dir, "standard", "", cfg, HostPorts::local_default(&dir)).unwrap()
}

async fn probe(s: &mut KernelSession, requests: &Requests, forbidden: &str) {
    let checkpoint = s.tree.active_wire_items(s.config.provider)[0].clone();
    assert!(matches!(
        s.submit_turn("Report status.", vec![]).await,
        KernelTurnOutcome::Completed(_)
    ));
    let log = requests.lock().unwrap();
    let messages = log.last().unwrap()["messages"].as_array().unwrap();
    assert_eq!(messages.last().unwrap()["content"], "Report status.");
    assert!(
        messages.contains(&checkpoint),
        "cold foreground request lost its manifest"
    );
    let payload = serde_json::to_string(messages).unwrap();
    assert!(!payload.contains("parked-") && !payload.contains(forbidden));
}

#[tokio::test]
async fn rolling_manifest_survives_a_hundred_turns_three_cuts_and_cold_branch_switches() {
    use TodoStatus::{InProgress, Pending};
    let (_dir, mut s, _, requests) = session("Checkpoint.").await;
    s.config.compaction.enabled = false;
    let mut facts = BranchFacts::default();
    constraint(&mut s, &mut facts, SHARED).await;
    edit(&mut s, &mut facts, "base-edit", "original", "shared");
    todo_list(
        &mut s,
        &mut facts,
        "base-list",
        &[("schema", Pending), ("notes", Pending)],
    );
    check(&mut s, &mut facts, CHECK, 1, 2);
    check(&mut s, &mut facts, "lint-schema", 1, 4);
    dialogue(&mut s, "shared", 104);
    let mut main_cuts = Vec::new();
    cut(&mut s, &facts, &mut main_cuts).await;
    let mut side_cuts = main_cuts.clone();
    let mut side_facts = facts.clone();

    constraint(&mut s, &mut facts, MAIN).await;
    edit(&mut s, &mut facts, "main-edit", "shared", "main");
    check(&mut s, &mut facts, CHECK, 2, 9);
    todo_list(&mut s, &mut facts, "main-list", &[("schema", InProgress)]);
    dialogue(&mut s, "main", 8);
    cut(&mut s, &facts, &mut main_cuts).await;

    dialogue(&mut s, "repair", 8);
    // A later edit claims a different SHA in stdout without a mutation receipt.
    tool_result(&mut s, "unconfirmed-edit", "Edit", None);
    check(&mut s, &mut facts, CHECK, 3, 0); // Must not clear the unrelated lint failure.
    todo_list(&mut s, &mut facts, "clear-list", &[]); // Ends in a tool result: full-tail cut.
    cut(&mut s, &facts, &mut main_cuts).await;

    s.switch_branch(&side_cuts[0], None).await.unwrap();
    s = reopen(s);
    assert_cut(&s, &side_facts, &side_cuts);
    constraint(&mut s, &mut side_facts, SIDE).await;
    edit(&mut s, &mut side_facts, "side-edit", "shared", "side");
    check(&mut s, &mut side_facts, CHECK, 2, 17);
    todo_list(&mut s, &mut side_facts, "side-list", &[("export", Pending)]);
    dialogue(&mut s, "side", 8);
    cut(&mut s, &side_facts, &mut side_cuts).await;

    // The later sibling physically follows main in JSONL but is not its ancestor.
    for (lineage, state, foreign) in [(&main_cuts, &facts, SIDE), (&side_cuts, &side_facts, MAIN)] {
        s.switch_branch(lineage.last().unwrap(), None)
            .await
            .unwrap();
        s = reopen(s);
        assert_cut(&s, state, lineage);
        probe(&mut s, &requests, foreign).await;
    }
}

#[tokio::test]
async fn opaque_short_summary_is_rejected_when_the_manifest_erases_the_savings() {
    let (_dir, mut s, events, requests) = session("OK").await;
    let quote = format!("Never modify {}.", "protected-segment/".repeat(64));
    wire(
        &mut s,
        "one",
        json!({"role":"user","content":quote}),
        FactReceipt::user_input(&quote),
    );
    append(&mut s, "assistant", "Keep this tail.");
    let before = s.tree.active_wire_items(s.config.provider);
    let prose_only = [
        crate::compaction::summary_item(s.config.provider, "OK", None),
        before[1].clone(),
    ];
    assert!(wire_cost(&s, &prose_only) < wire_cost(&s, &before));
    let leaf = s.tree.active_leaf_id().unwrap().to_owned();
    let nodes_before = s.tree.len();
    let err = s.compact_now(None, "manual").await.unwrap_err();
    assert!(err.to_string().contains("reduce context"), "{err}");
    assert!(
        !requests.lock().unwrap().is_empty(),
        "the summarizer must actually run"
    );
    assert!(!events
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, KernelEvent::CompactionCompleted { .. })));
    let cold = reopen(s);
    assert_eq!(
        cold.tree.len(),
        nodes_before,
        "unprofitable cut was persisted"
    );
    assert_eq!(cold.tree.active_leaf_id(), Some(leaf.as_str()));
    assert_eq!(cold.tree.active_wire_items(cold.config.provider), before);
}

#[test]
fn sourced_directives_keep_multiline_literals_and_explicit_decisions_are_not_model_todos() {
    let kind = ProviderKind::OpenAiChat;
    let mut tree = SessionTree::in_memory("", "test");
    let policy = "Allowed paths:\n```\nsrc/a.rs\nsrc/b.rs\n```";
    let text = format!("{policy}\n\nPending: choose a format\n> Never import this quote.\n```\nMust not promote this sample.\n```");
    let user = tree
        .append_wire_item_with_receipt(
            None,
            kind,
            json!({"role":"user","content":text}),
            None,
            FactReceipt::user_input(&text),
        )
        .unwrap();
    let facts = tree.prepare_compaction_manifest(None).unwrap().facts;
    assert_eq!(
        facts.hard_constraints.into_iter().collect::<Vec<_>>(),
        [(policy.into(), user.clone())]
    );
    assert_eq!(facts.pending_decisions["choose a format"], user);
    let resolved = "Resolved: choose a format";
    let forged = tree.append_wire_item_with_receipt(
        None,
        kind,
        json!({"role":"assistant","content":resolved}),
        None,
        FactReceipt::user_input(resolved),
    );
    assert!(forged.is_err());
    let wrong_role = tree.append_wire_item_with_receipt(None, ProviderKind::Anthropic,
        json!({"role":"user","content":[{"type":"tool_result","tool_use_id":"x","content":resolved}]}),
        None, FactReceipt::user_input(resolved));
    assert!(wrong_role.is_err());
    tree.append_wire_item_with_receipt(
        None,
        kind,
        json!({"role":"user","content":resolved}),
        None,
        FactReceipt::user_input(resolved),
    )
    .unwrap();
    let facts = tree.prepare_compaction_manifest(None).unwrap().facts;
    assert!(facts.pending_decisions.is_empty() && facts.pending_items.is_none());
}

#[test]
fn old_user_declarations_with_corroborating_wire_and_hint_survive_an_index_only_cold_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("session.jsonl");
    let kind = ProviderKind::OpenAiChat;
    let mut tree = SessionTree::open_or_create(&path, "", "old").unwrap();
    let hint = |text: &str| {
        Some(DisplayHint {
            role: Some("user".into()),
            preview: Some(text.chars().take(120).collect()),
            tool_name: None,
        })
    };
    let quote = "Do not delete the database.";
    let user = tree
        .append_wire_item(
            None,
            kind,
            json!({"role":"user","content":quote}),
            hint(quote),
        )
        .unwrap();
    tree.append_wire_item(
        None,
        kind,
        json!({"role":"user","content":"Must delete it. Move on."}),
        hint("Move on."),
    )
    .unwrap();
    let manifest = tree.prepare_compaction_manifest(None).unwrap();
    assert_eq!(manifest.facts.hard_constraints.len(), 1);
    assert_eq!(manifest.facts.hard_constraints[quote], user);
    let cut = tree
        .append_compaction_with_manifest(
            None,
            SessionEntryKind::Compaction {
                summary: "legacy conversation".into(),
                kept_from_entry_id: None,
                tokens_before: 90,
                archive_ref: None,
                receipt: None,
            },
            manifest.clone(),
        )
        .unwrap();
    drop(tree);
    for cold in [
        SessionTree::load(&path).unwrap(),
        SessionTree::load_history_index(&path).unwrap(),
    ] {
        assert!(
            cold.get(&user).unwrap().fact_receipt.is_none(),
            "do not invent a persisted receipt"
        );
        assert_eq!(
            cold.get(&cut).unwrap().compaction_manifest.as_deref(),
            Some(&manifest)
        );
    }
}
