//! EditTool's transaction boundary, exercised through its public workspace/checkpoint ports.

use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use async_trait::async_trait;
use flint_harness::EditTool;
use flint_kernel::{
    noop_update_sink, shell::ShellRunResult, transcript::sha256_hex, CheckpointBoundary,
    CheckpointPort, ExecCommandRequest, GrepMatch, HostPorts, KernelConfig, KernelTool,
    PermissionIntent, ToolCtx, ToolError, ToolOutput, WorkspaceDirEntry, WorkspaceError,
    WorkspacePort, WorkspaceStat,
};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

const FILE: &str = "sample.txt";

#[derive(Default)]
struct File {
    bytes: Vec<u8>,
    external_write: Option<Vec<u8>>,
    reads: usize,
    atomic_attempts: usize,
    plain_writes: usize,
    mutations: Vec<(String, String)>,
}

struct Probe<const ATOMIC: bool>(Mutex<File>);

impl<const ATOMIC: bool> Probe<ATOMIC> {
    fn new(text: &str) -> Arc<Self> {
        Arc::new(Self(Mutex::new(File {
            bytes: text.as_bytes().to_vec(),
            ..File::default()
        })))
    }

    fn assert_effects(
        &self,
        text: &str,
        reads: usize,
        atomic: usize,
        plain: usize,
        mutations: usize,
    ) {
        let file = self.0.lock().unwrap();
        assert_eq!(file.bytes.as_slice(), text.as_bytes(), "published bytes");
        assert_eq!(file.reads, reads, "reads through the port");
        assert_eq!(file.atomic_attempts, atomic, "conditional commit attempts");
        assert_eq!(file.plain_writes, plain, "unconditional writes");
        assert_eq!(file.mutations.len(), mutations, "checkpoint mutations");
    }
}

// Both host generations can read and write. Only the newer one implements CAS;
// the old host must exercise the *actual* WorkspacePort default, not a mock error.
macro_rules! workspace_port {
    ($atomic:literal { $($cas:tt)* }) => {
        #[async_trait]
        impl WorkspacePort for Probe<$atomic> {
            fn root_path(&self) -> &Path {
                Path::new("/remote")
            }
            fn is_remote(&self) -> bool {
                true
            }
            async fn read_file(&self, path: &Path) -> Result<Vec<u8>, WorkspaceError> {
                assert_eq!(path, Path::new(FILE));
                let mut file = self.0.lock().unwrap();
                file.reads += 1;
                Ok(file.bytes.clone())
            }
            async fn write_file(&self, path: &Path, content: &[u8]) -> Result<(), WorkspaceError> {
                assert_eq!(path, Path::new(FILE));
                let mut file = self.0.lock().unwrap();
                file.plain_writes += 1;
                file.bytes = content.to_vec();
                Ok(())
            }
            $($cas)*
            async fn remove_file(&self, _: &Path) -> Result<(), WorkspaceError> {
                unreachable!()
            }
            async fn stat(&self, _: &Path) -> Result<WorkspaceStat, WorkspaceError> {
                unreachable!()
            }
            async fn read_dir(&self, _: &Path) -> Result<Vec<WorkspaceDirEntry>, WorkspaceError> {
                unreachable!()
            }
            async fn glob(&self, _: &str, _: Option<&Path>, _: usize) -> Result<Vec<String>, WorkspaceError> {
                unreachable!()
            }
            async fn grep(&self, _: &str, _: Option<&Path>, _: usize) -> Result<Vec<GrepMatch>, WorkspaceError> {
                unreachable!()
            }
            async fn exec_command(&self, _: ExecCommandRequest, _: CancellationToken) -> Result<ShellRunResult, WorkspaceError> {
                unreachable!()
            }
        }
    };
}

workspace_port!(false {});
workspace_port!(true {
    async fn atomic_write_file_if_unchanged(
        &self,
        path: &Path,
        expected: &[u8],
        replacement: &[u8],
    ) -> Result<bool, WorkspaceError> {
        assert_eq!(path, Path::new(FILE));
        let mut file = self.0.lock().unwrap();
        file.atomic_attempts += 1;
        if let Some(external) = file.external_write.take() {
            file.bytes = external;
        }
        if file.bytes.as_slice() != expected {
            return Ok(false);
        }
        file.bytes = replacement.to_vec();
        Ok(true)
    }
});

#[async_trait]
impl<const ATOMIC: bool> CheckpointPort for Probe<ATOMIC> {
    async fn capture_boundary(
        &self,
        _: &str,
        _: &str,
        _: u64,
        _: CheckpointBoundary,
    ) -> Option<String> {
        unreachable!()
    }

    async fn record_file_mutation(
        &self,
        session: &str,
        turn: &str,
        path: &Path,
        before_sha: Option<&str>,
        after_sha: Option<&str>,
    ) {
        assert_eq!((session, turn, path), ("session", "turn", Path::new(FILE)));
        let mut file = self.0.lock().unwrap();
        let after_sha = after_sha.unwrap();
        assert_eq!(
            after_sha,
            sha256_hex(&file.bytes),
            "checkpoint must follow publication"
        );
        file.mutations
            .push((before_sha.unwrap().to_owned(), after_sha.to_owned()));
    }
}

async fn run(
    port: &Arc<impl WorkspacePort + CheckpointPort + 'static>,
    input: Value,
) -> Result<ToolOutput, ToolError> {
    let root = port.root_path();
    let ctx = ToolCtx {
        session_id: "session".into(),
        session_dir: root.join("session"),
        turn_id: "turn".into(),
        call_id: "call".into(),
        config: KernelConfig {
            workdir: root.into(),
            ..Default::default()
        }
        .into(),
        ports: HostPorts {
            workspace: port.clone(),
            checkpoints: port.clone(),
            ..HostPorts::local_default(root)
        },
        cancel: Default::default(),
    };
    assert!(matches!(
        EditTool.permission_intents(&input, &ctx).as_slice(),
        [PermissionIntent::WritePath { path }] if path == FILE
    ));
    EditTool.execute(input, &ctx, noop_update_sink()).await
}

fn hunk(old: &str, new: &str) -> Value {
    json!({ "old_string": old, "new_string": new })
}

fn batch(hunks: impl IntoIterator<Item = Value>) -> Value {
    json!({ "path": FILE, "edits": hunks.into_iter().collect::<Vec<_>>() })
}

fn lines(prefix: &str) -> String {
    (0..10).map(|i| format!("{prefix}-{i}\n")).collect()
}

fn ten_hunks() -> Vec<Value> {
    (0..10)
        .map(|i| hunk(&format!("old-{i}"), &format!("replacement-{i}")))
        .collect()
}

fn range(hunk: usize, start_line: usize, end_line: usize, start: usize, end: usize) -> Value {
    json!({ "hunk": hunk, "start_line": start_line, "end_line": end_line, "start_byte": start, "end_byte": end })
}

#[tokio::test]
async fn local_batch_keeps_crlf_on_disk_and_publishes_one_complete_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(FILE);
    let before = lines("old").replace('\n', "\r\n");
    let after = lines("replacement").replace('\n', "\r\n");
    std::fs::write(&path, &before).unwrap();
    let ctx = ToolCtx {
        session_id: "session".into(),
        session_dir: dir.path().into(),
        turn_id: "turn".into(),
        call_id: "call".into(),
        config: KernelConfig {
            workdir: dir.path().into(),
            ..Default::default()
        }
        .into(),
        ports: HostPorts::local_default(dir.path()),
        cancel: Default::default(),
    };
    let mut invalid = ten_hunks();
    invalid[9] = hunk("not in the snapshot", "never");
    let rejected = EditTool
        .execute(batch(invalid), &ctx, noop_update_sink())
        .await
        .unwrap();
    assert!(rejected.is_error);
    assert_eq!(std::fs::read(&path).unwrap(), before.as_bytes());
    #[cfg(unix)]
    let mut old_reader = std::fs::File::open(&path).unwrap();
    let accepted = EditTool
        .execute(batch(ten_hunks()), &ctx, noop_update_sink())
        .await
        .unwrap();
    assert!(!accepted.is_error, "{}", accepted.content_for_llm);
    assert_eq!(std::fs::read(&path).unwrap(), after.as_bytes());
    #[cfg(unix)]
    {
        // A reader that was already open still sees the complete old inode, not
        // even one of the ten replacements. New opens above see the new inode.
        use std::io::Read;
        let mut contents = Vec::new();
        old_reader.read_to_end(&mut contents).unwrap();
        assert_eq!(contents, before.as_bytes());
    }
}

#[tokio::test]
async fn edit_ten_hunks_commit_once_and_checkpoint_original_and_final_bytes() {
    let before = lines("old");
    let after = lines("replacement");
    let port = Probe::<true>::new(&before);
    let out = run(&port, batch(ten_hunks().into_iter().rev()))
        .await
        .unwrap();
    assert!(!out.is_error, "{}", out.content_for_llm);
    let data = out.structured_result.unwrap();
    assert_eq!(data["hunks_applied"], 10);
    assert_eq!(data["replacements"], 10);
    assert_eq!(data["lines_added"], 10);
    assert_eq!(data["lines_removed"], 10);
    assert!(data["diff"].as_str().unwrap().contains("+replacement-9"));
    port.assert_effects(&after, 1, 1, 0, 1);
    assert_eq!(
        port.0.lock().unwrap().mutations[0],
        (sha256_hex(before.as_bytes()), sha256_hex(after.as_bytes()))
    );
}

#[tokio::test]
async fn edit_last_hunk_mismatch_reports_context_without_publishing_any_hunk() {
    let before = lines("old");
    let port = Probe::<true>::new(&before);
    let mut hunks = ten_hunks();
    hunks[9] = hunk("old-9\nabsent", "never");
    let out = run(&port, batch(hunks)).await.unwrap();
    assert!(out.is_error && out.content_for_llm.contains("hunk 10"));
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "not_found");
    assert_eq!(data["hunk"], 10);
    assert_eq!(data["candidate_ranges"], json!([range(10, 10, 10, 54, 59)]));
    port.assert_effects(&before, 1, 0, 0, 0);
}

#[tokio::test]
async fn edit_cannot_match_an_earlier_hunks_replacement() {
    let port = Probe::<true>::new("original");
    let out = run(
        &port,
        batch([hunk("original", "future"), hunk("future", "final")]),
    )
    .await
    .unwrap();
    assert!(out.is_error && out.content_for_llm.contains("none"));
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "not_found");
    assert_eq!(data["hunk"], 2);
    assert_eq!(data["candidate_ranges"], json!([]));
    port.assert_effects("original", 1, 0, 0, 0);
}

#[tokio::test]
async fn edit_ambiguity_reports_exact_original_line_and_byte_ranges() {
    let before = "é\nsame\nsame\n";
    let port = Probe::<true>::new(before);
    let out = run(&port, batch([hunk("é", "longer"), hunk("same\n", "new")]))
        .await
        .unwrap();
    assert!(out.is_error);
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "ambiguous");
    assert_eq!(data["hunk"], 2);
    assert_eq!(
        data["candidate_ranges"],
        json!([range(2, 2, 2, 3, 8), range(2, 3, 3, 8, 13)])
    );
    port.assert_effects(before, 1, 0, 0, 0);
}

#[tokio::test]
async fn edit_rejects_nonunique_hunk_even_if_its_matches_overlap_each_other() {
    let before = "a\nééé";
    let port = Probe::<true>::new(before);
    let out = run(&port, batch([hunk("a", "b"), hunk("éé", "x")]))
        .await
        .unwrap();
    assert!(out.is_error);
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "ambiguous");
    assert_eq!(
        data["candidate_ranges"],
        json!([range(2, 2, 2, 2, 6), range(2, 2, 2, 4, 8)])
    );
    port.assert_effects(before, 1, 0, 0, 0);
}

#[tokio::test]
async fn edit_checks_replace_all_for_overlap_even_beyond_diagnostic_limit() {
    let before = "x ".repeat(10) + "(x)";
    let port = Probe::<true>::new(&before);
    let all = json!({ "old_string": "x", "new_string": "y", "replace_all": true });
    let out = run(&port, batch([all, hunk("(x)", "z")])).await.unwrap();
    assert!(out.is_error && out.content_for_llm.contains("overlaps hunk 1"));
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "overlap");
    assert_eq!(data["hunk"], 2);
    assert_eq!(
        data["candidate_ranges"],
        json!([range(2, 1, 1, 20, 23), range(1, 1, 1, 21, 22)])
    );
    port.assert_effects(&before, 1, 0, 0, 0);
}

#[tokio::test]
async fn edit_pure_crlf_adapts_inserted_newlines_even_for_exact_single_line_match() {
    let port = Probe::<true>::new("solo\r\nleft\r\nright\r\neof");
    let out = run(
        &port,
        batch([
            hunk("solo", "one\ntwo\r\nthree"),
            hunk("left\nright", "A\nB"),
        ]),
    )
    .await
    .unwrap();
    assert!(!out.is_error, "{}", out.content_for_llm);
    port.assert_effects("one\r\ntwo\r\nthree\r\nA\r\nB\r\neof", 1, 1, 0, 1);
}

#[tokio::test]
async fn edit_mixed_endings_keep_literal_matches_and_only_adapt_crlf_fallbacks() {
    let port = Probe::<true>::new("a\r\nb\r\na\nb\nc\r\nd\r\nsingle");
    let args = batch([
        hunk("a\nb", "L\nF"),
        hunk("c\nd", "R\nN"),
        hunk("single", "one\ntwo"),
    ]);
    let out = run(&port, args).await.unwrap();
    assert!(!out.is_error, "{}", out.content_for_llm);
    port.assert_effects("a\r\nb\r\nL\nF\nR\r\nN\r\none\ntwo", 1, 1, 0, 1);
}

#[tokio::test]
async fn edit_stale_file_reports_snapshot_ranges_without_blaming_a_hunk() {
    let before = "é\r\nold\r\nlast\r\nkeep";
    let external = format!("unrelated change\n{before}");
    let port = Probe::<true>::new(before);
    port.0.lock().unwrap().external_write = Some(external.as_bytes().to_vec());
    let out = run(
        &port,
        batch([hunk("é\nold\n", "new\n"), hunk("last", "end")]),
    )
    .await
    .unwrap();
    assert!(
        out.is_error
            && out
                .content_for_llm
                .starts_with("Edit sample.txt: write conflict")
    );
    assert!(out.content_for_llm.contains("original snapshot"));
    let data = out.structured_result.unwrap();
    assert_eq!(data["reason"], "stale");
    assert!(data.get("hunk").is_none());
    assert_eq!(data["range_source"], "original_snapshot");
    assert_eq!(
        data["candidate_ranges"],
        json!([range(1, 1, 2, 0, 9), range(2, 3, 3, 9, 13)])
    );
    port.assert_effects(&external, 1, 1, 0, 0);
}

#[tokio::test]
async fn edit_old_port_rejects_batches_but_keeps_legacy_single_replacement() {
    let before = "a b";
    let port = Probe::<false>::new(before);
    for (i, args) in [
        batch([hunk("a", "c"), hunk("b", "d")]),
        batch([hunk("a", "c")]),
    ]
    .into_iter()
    .enumerate()
    {
        let err = run(&port, args).await.unwrap_err();
        assert!(err
            .to_string()
            .contains("does not support atomic conditional writes"));
        port.assert_effects(before, i + 1, 0, 0, 0);
    }
    let out = run(
        &port,
        json!({ "path": FILE, "old_string": "a", "new_string": "c" }),
    )
    .await
    .unwrap();
    assert!(!out.is_error, "{}", out.content_for_llm);
    // The old port's top-level, single-edit fallback re-reads before its plain write.
    port.assert_effects("c b", 4, 0, 1, 1);
}
