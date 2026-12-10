use super::*;
use crate::config::FlintStorageRoots;
use crate::sessions::{self, DialogTurnData, SessionStore};
use serde_json::json;

const SID: &str = "rollback-session";
const ROLLBACK: &str = "rollback_session_to_turn";
const KEEP: (usize, &str) = (2, "opaque-keep");
const TARGET: (usize, &str) = (7, "opaque-target");
const LATER: (usize, &str) = (13, "opaque-later");
const CHAT: (usize, &str) = (21, "opaque-chat-only");
const TURNS: &[(usize, &str)] = &[KEEP, TARGET, LATER, CHAT];

fn register_sessions(router: &mut DaemonRouter, dir: &TempTestDir) {
    let roots = FlintStorageRoots::from_user_root(dir.path.join("data"));
    sessions::register_session_commands(router, Arc::new(SessionStore::with_roots(roots, None)));
}

pub(super) fn setup_rollback_router(label: &str) -> TestHarness {
    let mut h = setup_router(label);
    register_sessions(&mut h.router, &h.dir);
    h
}

fn scoped(scope: &Value, mut fields: Value) -> Value {
    fields
        .as_object_mut()
        .unwrap()
        .extend(scope.as_object().unwrap().clone());
    fields
}

async fn rpc(
    router: &DaemonRouter,
    events: &DaemonEventBus,
    method: &str,
    request: Value,
) -> Value {
    let res = router
        .dispatch(method, json!({ "request": request }), events.clone())
        .await;
    assert!(res.error.is_none(), "{method}: {:?}", res.error);
    res.result.expect("RPC result")
}

/// Seed real persisted turns. `scope` is the unwrapped workspaceId/workspacePath/sessionId object.
pub(super) async fn save_rollback_turns(
    router: &DaemonRouter,
    events: &DaemonEventBus,
    scope: &Value,
    turns: &[(usize, &str)],
) {
    for &(index, id) in turns {
        let turn = json!({
            "sessionId": scope["sessionId"], "turnId": id, "turnIndex": index,
            "timestamp": 1_700_000_000_000u64 + index as u64, "status": "completed",
            "userMessage": { "id": format!("msg-{id}"), "content": format!("Prompt for {id}") }
        });
        rpc(
            router,
            events,
            "save_session_turn",
            scoped(scope, json!({ "turnData": turn })),
        )
        .await;
    }
}

struct Fixture {
    h: TestHarness,
    scope: Value,
    workspace: PathBuf,
}

impl Fixture {
    async fn new(label: &str) -> Self {
        let h = setup_rollback_router(label);
        let workspace = h.dir.path.join("workspace");
        fs::create_dir(&workspace).unwrap();
        let scope =
            json!({ "workspaceId": "ws-rollback", "workspacePath": workspace, "sessionId": SID });
        save_rollback_turns(&h.router, &h.events, &scope, TURNS).await;
        let f = Self {
            h,
            scope,
            workspace,
        };

        fs::write(f.workspace.join("z.txt"), b"original z\n").unwrap();
        for (index, file, after) in [
            (KEEP.0, "a.txt", "kept edit\n"),
            (TARGET.0, "a.txt", "target edit\n"),
            (LATER.0, "a.txt", "later edit\n"),
            (LATER.0, "created.txt", "created later\n"),
            (LATER.0, "z.txt", "later z\n"),
        ] {
            f.call(
                "create_file_snapshot",
                json!({
                    "turnIndex": index, "filePath": file, "afterContent": after, "applyToDisk": true
                }),
            )
            .await;
        }

        assert_eq!(
            fs::read(f.workspace.join("a.txt")).unwrap(),
            b"later edit\n"
        );
        assert_eq!(
            fs::read(f.workspace.join("created.txt")).unwrap(),
            b"created later\n"
        );
        assert_eq!(fs::read(f.workspace.join("z.txt")).unwrap(), b"later z\n");
        let restored = f.history().await;
        let identities: Vec<_> = restored["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["turnIndex"].as_u64().unwrap() as usize,
                    t["turnId"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(identities, TURNS);
        assert_eq!(
            f.call("get_session_turns", json!({})).await,
            json!([KEEP.0, TARGET.0, LATER.0])
        );
        f
    }

    async fn call(&self, method: &str, fields: Value) -> Value {
        rpc(
            &self.h.router,
            &self.h.events,
            method,
            scoped(&self.scope, fields),
        )
        .await
    }

    async fn history(&self) -> Value {
        self.call("restore_session_with_turns", json!({})).await
    }

    async fn operations(&self) -> Value {
        self.call("get_session_operations", json!({})).await
    }

    async fn revision(&self) -> String {
        let turns: Vec<DialogTurnData> =
            serde_json::from_value(self.history().await["turns"].clone()).unwrap();
        // Use the catalog the daemon exposes to clients, not a test-specific revision algorithm.
        crate::chat_ai::build_turn_catalog(SID, &turns)["revision"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    fn reopen(&mut self) {
        self.h.router = DaemonRouter::new(); // drop both stores, retain the temporary disk
        let ai = AiToolsStore::new(
            self.h.dir.path.join("data"),
            Arc::clone(&self.h.config_store),
        );
        register_ai_tools_commands(&mut self.h.router, Arc::new(ai));
        register_sessions(&mut self.h.router, &self.h.dir);
    }

    async fn assert_boundary_on_reopen(&mut self, turns: Value, operations: Value) {
        assert_eq!(self.history().await["turns"], turns);
        assert_eq!(self.operations().await, operations);
        self.reopen();
        assert_eq!(self.history().await["turns"], turns, "reopened history");
        assert_eq!(self.operations().await, operations, "reopened snapshots");
    }

    async fn assert_rejected_unchanged(&self, fields: Value) {
        let history = self.history().await;
        let operations = self.operations().await;
        let before = file_bytes(&self.h.dir.path);
        let request = scoped(&self.scope, fields);
        let res = self
            .h
            .router
            .dispatch(
                ROLLBACK,
                json!({ "request": request }),
                self.h.events.clone(),
            )
            .await;
        assert!(
            res.error.is_some(),
            "expected rejection for {request}, got {res:?}"
        );

        // Check disk first: a subsequent restore must not get a chance to repair evidence.
        let after = file_bytes(&self.h.dir.path);
        for path in before.keys().chain(after.keys()) {
            assert!(
                before.get(path) == after.get(path),
                "{request}: changed bytes or existence of {}",
                path.display()
            );
        }
        assert_eq!(
            self.history().await,
            history,
            "{request}: visible history changed"
        );
        assert_eq!(
            self.operations().await,
            operations,
            "{request}: visible snapshots changed"
        );
    }
}

/// Include names as well as bytes: a lost blob, new revert marker or removed file matters.
fn file_bytes(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                walk(root, &path, out);
            } else {
                out.insert(
                    path.strip_prefix(root).unwrap().to_owned(),
                    fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(root, root, &mut out);
    out
}

#[tokio::test]
async fn stale_catalog_revision_cannot_change_files_snapshots_or_history() {
    let f = Fixture::new("stale-revision").await;
    let stale = f.revision().await;
    save_rollback_turns(&f.h.router, &f.h.events, &f.scope, &[(34, "new-message")]).await;
    assert_ne!(stale, f.revision().await);
    f.assert_rejected_unchanged(json!({
        "targetTurnId": TARGET.1, "expectedStorageTurnIndex": TARGET.0, "expectedCatalogRevision": stale
    })).await;
}

#[tokio::test]
async fn invalid_target_or_index_never_falls_back_to_an_ordinal_or_numeric_id() {
    let f = Fixture::new("invalid-target").await;
    for fields in [
        json!({ "targetTurnId": TARGET.1, "expectedStorageTurnIndex": 99 }),
        json!({ "targetTurnId": TARGET.1, "expectedStorageTurnIndex": KEEP.0 }),
        json!({ "targetTurnId": TARGET.1, "expectedStorageTurnIndex": 1 }), // UI ordinal, not storage index
        json!({}),
        json!({ "expectedStorageTurnIndex": TARGET.0 }),
        json!({ "targetTurnId": "not-a-turn" }),
        json!({ "targetTurnId": "not-a-turn", "expectedStorageTurnIndex": TARGET.0 }),
        // This string names an existing storage index but is NOT a persisted turn ID.
        json!({ "targetTurnId": TARGET.0.to_string() }),
        json!({ "targetTurnId": TARGET.0.to_string(), "expectedStorageTurnIndex": TARGET.0 }),
        json!({ "targetTurnId": "999" }),
    ] {
        f.assert_rejected_unchanged(fields).await;
    }
}

// Assemble just the production owners that participate in this RPC. Start the
// before-ready hooks, as the NDJSON host does, so queue/branch handlers and
// journal recovery aren't inadvertently bypassed by direct router dispatch.
struct NativeHost {
    router: Arc<DaemonRouter>,
    events: DaemonEventBus,
    port: Arc<crate::checkpoint_bridge::DaemonCheckpointPort>,
    scope: Value,
}

impl NativeHost {
    async fn open(base: &Path, workspace: &Path) -> Self {
        use crate::{checkpoint_bridge, kernel, workspace::WorkspaceStore};
        let roots = FlintStorageRoots::from_user_root(base.to_owned());
        let config = Arc::new(ConfigStore::new(base.join("config.json")));
        let ws = Arc::new(WorkspaceStore::with_roots(roots.clone()));
        let id = ws.open_path(workspace.to_str().unwrap()).await.unwrap().id;
        let sessions = Arc::new(SessionStore::with_roots(roots, Some(ws.clone())));
        let kernel = Arc::new(kernel::DaemonKernelManager::new(
            base.to_owned(),
            config.clone(),
            ws.clone(),
            sessions.clone(),
        ));
        let checkpoints = Arc::new(
            checkpoint_bridge::DaemonCheckpointService::from_turn_checkpoint_service(
                kernel.checkpoint_service(),
                ws,
                sessions.clone(),
                kernel.clone(),
            ),
        );
        let port = checkpoints.make_checkpoint_port(Some(id.clone()), workspace.to_owned(), false);
        let mut router = DaemonRouter::new();
        register_ai_tools_commands(
            &mut router,
            Arc::new(AiToolsStore::new(base.to_owned(), config.clone())),
        );
        sessions::register_session_commands_with_kernel(
            &mut router,
            sessions.clone(),
            Some(kernel.clone()),
        );
        kernel::register_kernel_commands(&mut router, kernel.clone());
        crate::chat_ai::register_chat_ai_commands_with_runtime(
            &mut router,
            config,
            sessions,
            None,
            Some(kernel),
        );
        checkpoint_bridge::register_checkpoint_commands(&mut router, checkpoints);
        let router = Arc::new(router);
        let events = DaemonEventBus::new(64);
        for hook in &router.before_ready_hooks {
            hook(&router, events.clone()).await.unwrap();
        }
        Self {
            router,
            events,
            port,
            scope: json!({"workspaceId":id, "workspacePath":workspace, "sessionId":SID}),
        }
    }

    async fn call(&self, method: &str, fields: Value) -> Value {
        rpc(
            &self.router,
            &self.events,
            method,
            scoped(&self.scope, fields),
        )
        .await
    }

    async fn capture(
        &self,
        tree: &mut flint_kernel::SessionTree,
        idx: usize,
        id: &str,
        boundary: flint_kernel::CheckpointBoundary,
    ) {
        use flint_kernel::{CheckpointPort, SessionEntryKind};
        let checkpoint_id = self
            .port
            .capture_boundary(SID, id, (idx + 1) as u64, boundary)
            .await
            .unwrap();
        tree.append(
            Some(id.to_owned()),
            SessionEntryKind::CheckpointRef {
                checkpoint_id,
                boundary,
            },
        )
        .unwrap();
    }

    async fn reject(&self, root: &Path, fields: Value) {
        let before = file_bytes(root);
        let res = self
            .router
            .dispatch(
                ROLLBACK,
                json!({"request":scoped(&self.scope, fields)}),
                self.events.clone(),
            )
            .await;
        assert!(res.error.is_some(), "expected rollback rejection: {res:?}");
        assert_eq!(
            file_bytes(root),
            before,
            "rejection changed a file, Git object, checkpoint or history"
        );
    }

    async fn assert_native_boundary(&self) {
        let view = self
            .call(
                "load_session_turn_window",
                json!({"targetStorageTurnIndex":KEEP.0}),
            )
            .await;
        assert_eq!(view["totalTurnCount"], 1);
        assert_eq!(view["targetTurnId"], KEEP.1);
        assert_eq!(
            self.call("get_session_turns", json!({})).await,
            json!([KEEP.0])
        );
        let checkpoints = self.call("get_turn_checkpoints", json!({})).await;
        let kept = checkpoints["checkpoints"].as_array().unwrap();
        assert_eq!(kept.len(), 2);
        assert!(kept
            .iter()
            .all(|r| r["turnId"] == KEEP.1 && r["turnIndex"] == KEEP.0));

        let nodes = self.call("flint_kernel_get_tree", json!({})).await;
        let active: Vec<_> = nodes
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["isOnActivePath"] == true)
            .collect();
        assert!(active
            .iter()
            .all(|n| n["turnId"].is_null() || n["turnId"] == KEEP.1));
        assert!(active
            .iter()
            .any(|n| n["turnId"] == KEEP.1 && n["isActiveLeaf"] == true));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_checkpoints_and_kernel_branch_share_the_reopened_boundary() {
    use flint_kernel::{CheckpointBoundary::*, SessionTree};
    let dir = TempTestDir::new("native-targeted-rollback");
    let base = dir.path.join("data");
    let workspace = dir.path.join("repo");
    fs::create_dir_all(&workspace).unwrap();
    run_git_sync(&workspace, &["init", "-q"]);
    let host = NativeHost::open(&base, &workspace).await;
    save_rollback_turns(&host.router, &host.events, &host.scope, TURNS).await;
    let mut tree = SessionTree::open_or_create(
        base.join("kernel_sessions").join(SID).join("session.jsonl"),
        workspace.to_str().unwrap(),
        "standard",
    )
    .unwrap();
    let bin = workspace.join("edited.bin");
    let removed = workspace.join("removed file.bin");
    fs::write(&bin, [0, 0xff]).unwrap();
    fs::write(&removed, [0xfe, 0, 0xaa]).unwrap();
    // A real user index must survive too; no checkout, reset or staging is allowed.
    run_git_sync(&workspace, &["add", "--", "removed file.bin"]);
    let git_index = fs::read(workspace.join(".git/index")).unwrap();

    for &(idx, id) in TURNS {
        host.capture(&mut tree, idx, id, BeforeTurn).await;
        match id {
            "opaque-keep" | "opaque-target" => {
                host.call("create_file_snapshot", json!({
                    "turnIndex":idx, "filePath":"mixed.txt", "applyToDisk":true, "afterContent":id
                })).await;
                if id == TARGET.1 {
                    fs::write(&bin, [1, 0xff]).unwrap();
                    fs::remove_file(&removed).unwrap();
                }
            }
            "opaque-later" => {
                fs::write(&bin, [2, 0xfe, 0]).unwrap();
                fs::write(workspace.join("created.txt"), "later").unwrap();
            }
            _ => (),
        }
        host.capture(&mut tree, idx, id, AfterTurn).await;
        if id == TARGET.1 {
            // An edit between (not inside) two retired turns.
            fs::write(workspace.join("between.txt"), "not part of a turn").unwrap();
        }
    }
    drop(tree);
    fs::write(
        workspace.join("after.txt"),
        "user edit after last checkpoint",
    )
    .unwrap();
    let view = host
        .call(
            "load_session_turn_window",
            json!({"targetStorageTurnIndex":TARGET.0}),
        )
        .await;
    let request = json!({ "targetTurnId":TARGET.1, "expectedStorageTurnIndex":TARGET.0,
        "expectedCatalogRevision":view["catalogRevision"] });
    host.reject(
        &dir.path,
        json!({"targetTurnId":TARGET.1, "expectedCatalogRevision":"old-revision"}),
    )
    .await;
    // An unrelated *later edit to the same file* is a conflict, not consent.
    fs::write(&bin, "user edit").unwrap();
    host.reject(&dir.path, request.clone()).await;
    fs::write(&bin, [2, 0xfe, 0]).unwrap();

    let outcome = host.call(ROLLBACK, request).await;
    assert_completed(
        &outcome,
        1,
        &["created.txt", "edited.bin", "mixed.txt", "removed file.bin"],
    );
    host.assert_native_boundary().await;
    drop(host);
    let reopened = NativeHost::open(&base, &workspace).await;
    reopened.assert_native_boundary().await;
    assert_eq!(fs::read(&bin).unwrap(), [0, 0xff]);
    assert_eq!(fs::read(&removed).unwrap(), [0xfe, 0, 0xaa]);
    assert_eq!(
        fs::read_to_string(workspace.join("mixed.txt")).unwrap(),
        KEEP.1
    );
    assert!(!workspace.join("created.txt").exists());
    assert_eq!(
        fs::read_to_string(workspace.join("between.txt")).unwrap(),
        "not part of a turn"
    );
    assert_eq!(
        fs::read_to_string(workspace.join("after.txt")).unwrap(),
        "user edit after last checkpoint"
    );
    assert_eq!(fs::read(workspace.join(".git/index")).unwrap(), git_index);
}

#[tokio::test]
async fn unpaired_kernel_checkpoint_is_rejected_before_retiring_history() {
    use flint_kernel::{CheckpointBoundary, CheckpointPort};
    let dir = TempTestDir::new("incomplete-kernel-checkpoint");
    let workspace = dir.path.join("repo");
    fs::create_dir(&workspace).unwrap();
    run_git_sync(&workspace, &["init", "-q"]);
    let host = NativeHost::open(&dir.path.join("data"), &workspace).await;
    save_rollback_turns(&host.router, &host.events, &host.scope, TURNS).await;
    assert!(host
        .port
        .capture_boundary(
            SID,
            TARGET.1,
            TARGET.0 as u64 + 1,
            CheckpointBoundary::BeforeTurn
        )
        .await
        .is_some());
    fs::write(workspace.join("unwitnessed.txt"), "no after boundary").unwrap();
    host.reject(&dir.path, json!({"targetTurnId":TARGET.1}))
        .await;
}

#[tokio::test]
async fn queue_owned_by_the_running_router_fences_even_a_settled_disk_target() {
    let mut f = Fixture::new("busy-rollback").await;
    let sessions = Arc::new(SessionStore::with_roots(
        FlintStorageRoots::from_user_root(f.h.dir.path.join("data")),
        None,
    ));
    // No model executor: submit stays queued until the host drains it.
    crate::chat_ai::register_chat_ai_commands_with_runtime(
        &mut f.h.router,
        f.h.config_store.clone(),
        sessions,
        None,
        None,
    );
    let router = Arc::new(f.h.router);
    for hook in &router.before_ready_hooks {
        hook(&router, f.h.events.clone()).await.unwrap();
    }
    let queue = rpc(&router, &f.h.events, "manage_dialog_queue", scoped(&f.scope, json!({
        "action":"submit", "message":{"turnId":"queued-but-not-persisted", "content":"later"}
    }))).await;
    assert_eq!(queue["items"].as_array().unwrap().len(), 1);
    let before = file_bytes(&f.h.dir.path);
    let denied = router
        .dispatch(
            ROLLBACK,
            json!({"request":scoped(&f.scope, json!({"targetTurnId":TARGET.1}))}),
            f.h.events.clone(),
        )
        .await;
    assert!(denied.error.unwrap().message.contains("empty queue"));
    assert_eq!(before, file_bytes(&f.h.dir.path));
}

#[tokio::test]
async fn failed_branch_switch_undoes_an_already_applied_file_and_history_suffix() {
    let mut f = Fixture::new("branch-refuses-rollback").await;
    let tree_path =
        f.h.dir
            .path
            .join("data/kernel_sessions")
            .join(SID)
            .join("session.jsonl");
    let mut tree = flint_kernel::SessionTree::open_or_create(
        tree_path,
        f.workspace.to_str().unwrap(),
        "standard",
    )
    .unwrap();
    tree.append(
        Some(TARGET.1.to_owned()),
        flint_kernel::SessionEntryKind::ModeSwitch {
            from_preset: "standard".into(),
            to_preset: "standard".into(),
        },
    )
    .unwrap();
    drop(tree);

    // Fail at the commit participant, not at preflight: observe the staged
    // workspace before refusing the switch as a newly busy runtime would.
    let workspace = f.workspace.clone();
    f.h.router
        .register("flint_kernel_switch_branch", move |_, _| {
            let workspace = workspace.clone();
            async move {
                assert_eq!(fs::read(workspace.join("a.txt")).unwrap(), b"kept edit\n");
                assert!(!workspace.join("created.txt").exists());
                Err("branch is now busy".into())
            }
        });
    let router = Arc::new(f.h.router);
    for hook in &router.before_ready_hooks {
        hook(&router, f.h.events.clone()).await.unwrap();
    }
    let before = file_bytes(&f.h.dir.path);
    let result = router
        .dispatch(
            ROLLBACK,
            json!({"request":scoped(&f.scope, json!({"targetTurnId":TARGET.1}))}),
            f.h.events.clone(),
        )
        .await;
    assert!(result.error.unwrap().message.contains("branch is now busy"));
    assert_eq!(file_bytes(&f.h.dir.path), before);
}

#[tokio::test]
async fn pending_rollback_is_undone_before_the_reopened_router_serves_history() {
    let f = Fixture::new("interrupted-rollback").await;
    let expected_history = f.history().await["turns"].clone();
    let expected_operations = f.operations().await;
    let base = f.h.dir.path.join("data");
    let sessions = SessionStore::with_roots(FlintStorageRoots::from_user_root(base.clone()), None);
    let dir = sessions
        .resolve_storage_directory(
            f.scope["workspaceId"].as_str(),
            f.scope["workspacePath"].as_str(),
            Some(SID),
        )
        .await
        .unwrap();
    let turn = fs::read_dir(dir.join("turns"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            serde_json::from_slice::<Value>(&fs::read(p).unwrap()).unwrap()["turnId"] == TARGET.1
        })
        .unwrap();
    let key = extract_snapshot_scope(&f.scope).workspace_key;
    let index = base.join("snapshots").join(key).join("index.json");
    let file = f.workspace.join("a.txt");
    let id = Uuid::new_v4();
    let pending = base
        .join("rollback-transactions")
        .join(format!("{id}.pending"));
    let backups: Vec<_> = [&file, &index, &turn]
        .into_iter()
        .enumerate()
        .map(|(i, p)| p.with_file_name(format!(".flint-rollback-{id}-{i}")))
        .collect();
    // On-disk state at a process interruption: the manifest is durable, two
    // replacements and one deletion were made, but there is no commit marker.
    atomic_write_json(
        &pending,
        &json!({"id":id, "session_dir":dir, "session_id":SID,
        "files":[[file,true],[index,true],[turn,true]], "kernel_commit_leaf":null}),
    )
    .unwrap();
    for (path, backup) in [&file, &index, &turn].iter().zip(&backups) {
        fs::rename(path, backup).unwrap();
    }
    fs::write(&file, "staged replacement").unwrap();
    fs::write(&index, "{}").unwrap();

    let mut router = DaemonRouter::new();
    register_ai_tools_commands(
        &mut router,
        Arc::new(AiToolsStore::new(base, f.h.config_store.clone())),
    );
    register_sessions(&mut router, &f.h.dir);
    drop(f.h.router);
    let router = Arc::new(router);
    for hook in &router.before_ready_hooks {
        hook(&router, f.h.events.clone()).await.unwrap();
    }
    assert!(!pending.exists() && backups.iter().all(|p| !p.exists()));
    assert_eq!(fs::read(&file).unwrap(), b"later edit\n");
    assert_eq!(
        rpc(
            &router,
            &f.h.events,
            "restore_session_with_turns",
            f.scope.clone()
        )
        .await["turns"],
        expected_history
    );
    assert_eq!(
        rpc(&router, &f.h.events, "get_session_operations", f.scope).await,
        expected_operations
    );
}

fn assert_names(value: &Value, expected: &[&str]) {
    let mut actual: Vec<&str> = value
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut expected = expected.to_vec();
    actual.sort_unstable();
    expected.sort_unstable();
    assert_eq!(actual, expected);
}

fn assert_completed(outcome: &Value, keep_count: usize, files: &[&str]) {
    let (boundary, id) = TURNS[keep_count];
    assert_eq!(outcome["status"], "completed");
    assert_eq!(outcome["sessionId"], SID);
    assert_eq!(outcome["targetTurnId"], id);
    assert_eq!(outcome["boundaryStorageTurnIndex"], boundary);
    assert_eq!(outcome["changed"], true);
    let retired: Vec<_> = TURNS[keep_count..].iter().map(|&(_, id)| id).collect();
    assert_eq!(outcome["hiddenTurnCount"], retired.len());
    assert_names(&outcome["retiredTurnIds"], &retired);
    assert_names(&outcome["restoredFiles"], files);
}

async fn rollback_sparse_suffix(guarded: bool) {
    let mut f = Fixture::new("sparse-suffix").await;
    let history = f.history().await;
    let ops = f.operations().await;
    let mut fields = json!({ "targetTurnId": TARGET.1 });
    if guarded {
        fields["expectedStorageTurnIndex"] = json!(TARGET.0);
        fields["expectedCatalogRevision"] = json!(f.revision().await);
    }
    let outcome = f.call(ROLLBACK, fields).await;
    assert_completed(&outcome, 1, &["a.txt", "created.txt", "z.txt"]);

    f.assert_boundary_on_reopen(json!([history["turns"][0]]), json!([ops[0]]))
        .await;
    assert_eq!(fs::read(f.workspace.join("a.txt")).unwrap(), b"kept edit\n");
    assert_eq!(
        fs::read(f.workspace.join("z.txt")).unwrap(),
        b"original z\n"
    );
    assert!(!f.workspace.join("created.txt").exists());
}

#[tokio::test]
async fn current_guards_accept_sparse_storage_index_and_opaque_id() {
    rollback_sparse_suffix(true).await;
}

#[tokio::test]
async fn opaque_id_alone_selects_the_same_durable_boundary() {
    rollback_sparse_suffix(false).await;
}

#[tokio::test]
async fn history_only_target_retires_even_without_snapshot_work() {
    let mut f = Fixture::new("chat-only").await;
    let history = f.history().await;
    let operations = f.operations().await;
    let workspace = file_bytes(&f.workspace);
    let outcome = f.call(ROLLBACK, json!({ "targetTurnId": CHAT.1 })).await;
    assert_completed(&outcome, 3, &[]);
    f.assert_boundary_on_reopen(
        json!(&history["turns"].as_array().unwrap()[..3]),
        operations,
    )
    .await;
    assert_eq!(file_bytes(&f.workspace), workspace);
}

#[tokio::test]
async fn missing_before_blob_cannot_restore_empty_bytes_or_partially_roll_back() {
    let f = Fixture::new("missing-blob").await;
    let z_history = f
        .call("get_file_change_history", json!({ "filePath": "z.txt" }))
        .await;
    let blob = z_history[0]["snapshot_id"].as_str().unwrap();
    let key = extract_snapshot_scope(&f.scope).workspace_key;
    let path =
        f.h.dir
            .path
            .join("data/snapshots")
            .join(key)
            .join("blobs")
            .join(format!("{blob}.dat"));
    assert_eq!(fs::read(&path).unwrap(), b"original z\n");
    fs::remove_file(path).unwrap();

    f.assert_rejected_unchanged(
        json!({ "targetTurnId": TARGET.1, "expectedStorageTurnIndex": TARGET.0 }),
    )
    .await;
}

#[tokio::test]
async fn later_file_restore_error_preserves_earlier_files_and_history() {
    let f = Fixture::new("blocked-restore").await;
    // z.txt sorts after the edit and the creation. A nonempty directory cannot
    // be atomically replaced by its before image, even when running as root.
    let blocked = f.workspace.join("z.txt");
    fs::remove_file(&blocked).unwrap();
    fs::create_dir(&blocked).unwrap();
    fs::write(blocked.join("keep.bin"), [0xff, 0x00, 0x80]).unwrap();

    f.assert_rejected_unchanged(
        json!({ "targetTurnId": TARGET.1, "expectedStorageTurnIndex": TARGET.0 }),
    )
    .await;
}
