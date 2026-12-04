# Wiring the M12 turn-checkpoint backend

The desktop delivery profile enables `flint-checkpoint`. The desktop host
registers the same checkpoint service with Tauri and the conversation
coordinator so IPC reads the checkpoints written by turn execution.

## 1. Cargo features

In `src/crates/assembly/core/Cargo.toml`:

```toml
[dependencies]
git2 = { workspace = true, optional = true }

[features]
flint-checkpoint = ["dep:git2"]
```

`git2` resolves from the workspace entry (`0.21`, `vendored-libgit2`). Do not
add `default-features = true`; the workspace policy already disables defaults.

`flint-checkpoint` alone covers the Git snapshot and index tests. Enable
`agent-runtime` alongside it for the execution and persisted rewind regression.

## 2. Module declaration

In `src/crates/assembly/core/src/lib.rs`:

```rust
#[cfg(feature = "flint-checkpoint")]
pub mod flint_checkpoint;
```

The feature must be part of the delivery profile that owns the turn executor
(for example the desktop product-full set). A host that enables the feature but
never registers the service simply carries dead code.

## 3. Host-owned state

Construct one service per process, give the coordinator a clone, and register it with Tauri:

```rust
let checkpoint_service = std::sync::Arc::new(
    openbitfun_core::flint_checkpoint::TurnCheckpointService::new(checkpoint_root),
);
coordinator.set_turn_checkpoint_service(checkpoint_service.clone());
app.manage(checkpoint_service);
```

`TurnCheckpointService` is `Send + Sync`. `checkpoint_root` is the host's
persistent application-data directory (for example
`data_dir()/turn-checkpoints`), not the workspace and not a temporary directory.
Git snapshots themselves are written into each workspace repository; the root
holds only the per-session JSON index, safety snapshots, and recovery journals.

A per-process mutex serializes capture, rewind, and truncation. Running two
processes against the same storage root is not supported.

## 4. Commands

Register these as `snake_case` Tauri commands with one structured request. Map
every `CheckpointError` to a string at the command boundary.

```rust
#[tauri::command]
pub async fn get_turn_checkpoints(
    state: State<'_, Arc<TurnCheckpointService>>,
    request: ListTurnCheckpointsRequest,
) -> Result<ListTurnCheckpointsResult, String>;

#[tauri::command]
pub async fn rewind_session_to_turn(
    state: State<'_, Arc<TurnCheckpointService>>,
    request: RewindSessionToTurnRequest,
) -> Result<RewindSessionToTurnResult, String>;

#[tauri::command]
pub async fn create_turn_checkpoint(
    state: State<'_, Arc<TurnCheckpointService>>,
    request: CreateCheckpointRequest,
) -> Result<TurnCheckpointRecord, String>;

#[tauri::command]
pub async fn truncate_turn_checkpoints(
    state: State<'_, Arc<TurnCheckpointService>>,
    request: TruncateTurnCheckpointsRequest,
) -> Result<Vec<TurnCheckpointSummary>, String>;
```

`ListTurnCheckpointsRequest`, `RewindSessionToTurnRequest`,
`ListTurnCheckpointsResult`, `RewindSessionToTurnResult`, and
`TurnCheckpointSummary` are the exact camelCase shapes in
`src/web-ui/src/features/turn-checkpoint/types.ts`. Do not add a second DTO layer
that renames their fields.

`CreateCheckpointRequest` is executor-facing. `workspace_path` is a real local
path (`PathBuf` in Rust). Do not let a webview supply an arbitrary workspace for
`create_turn_checkpoint`; the executor should derive it from the selected
workspace.

Two recovery helpers exist and may be exposed if the UI needs them:

```rust
service.recovery_journals(&session_id)
    -> Result<Vec<RewindRecoveryJournal>, CheckpointError>
service.restore_safety_snapshot(&session_id, &undo_snapshot_id)
    -> Result<RestoreOutcome, CheckpointError>
```

`restore_safety_snapshot` does not create another safety snapshot.

## 5. Turn-executor integration

The conversation coordinator captures `BeforeTurn` immediately before model
execution and `AfterTurn` before terminal turn persistence releases the session
for the next turn. It uses the persisted turn index, stable turn ID, and bound
workspace. Capture runs on the blocking pool; errors are logged without failing
the turn. Remote workspaces, subagents, and automated continuations are skipped.

Rewind holds the session maintenance and mutation guards while validating the
target. Workspace rewind restores Git data first; both scopes commit the
persisted conversation suffix through the legacy session revert commit path
before notifying history readers. That path does not apply the legacy file
restore. A missing `BeforeTurn` checkpoint lets the Web UI use legacy rollback
for conversation plus workspace only; it never restores files when the user
requested conversation-only rewind.

An `AfterTurn` checkpoint is never accepted as the rewind boundary.

## 6. Storage layout

```
<checkpoint_root>/<session_id>/session-workspace-checkpoints.json
<checkpoint_root>/<session_id>/rewind-safety/<snapshot_id>.json
<checkpoint_root>/<session_id>/rewind-recovery-<mutation_id>.json
```

Checkpoint commits and blobs live in the workspace Git object database under
`refs/flint/checkpoints/<sha256(session)[..16]>/<checkpoint_id>`. The user's
branch, index, `HEAD`, and reflog are never moved. Hidden refs are never pruned
by this module, so Git objects accumulate for every captured boundary; the JSON
index is capped at 512 records.

A non-Git workspace, a bare repository, or a workspace below a larger repository
root produces an `Unavailable` snapshot instead of an error. The UI must present
that as conversation-only.

## 7. Remote scenarios

The checkpoint index assumes the service can read the workspace and run Git. For
a remote workspace, the capture/restore side must execute on the remote host, not
in the desktop controller. If the host has no such path yet, the command must
return an explicit unsupported error; silently rewinding local files or pretending
success is a data-loss bug.

Every new desktop Tauri command needs one row in
`src/crates/contracts/product-domains/src/remote_surface/table.rs`. These commands
are not peer/controller-local UI chrome. Choose the remote-workspace stance that
matches where execution occurs, never `Unaudited`, then run
`pnpm run capabilities:generate`. For peer device mode, workspace paths must stay
POSIX on the wire and must not be joined with controller `std::path` semantics.

## 8. Contract and behavior caveats

- **Workspace rewind is workspace-wide.** It restores tracked changes and
  captured untracked files to the `BeforeTurn` boundary, and removes current
  untracked files that did not exist at that boundary. The pre-rewind safety
  snapshot is the only undo copy; `undo_snapshot_id` is returned on success.
- **One workspace per session.** The index key is
  `"<turn_index>-before|after"`, and `truncate_at_or_after` is session-wide.
  Reassigning a session to a different workspace overwrites records with the same
  key. If the product supports multiple workspaces per session, the host must
  encode workspace into the checkpoint id or extend the index before exposing
  that flow.
- `quality: "exact"` means no path was omitted. Ignored files are never captured
  and do not downgrade quality; changed symlinks, oversized files, non-regular
  files, submodules, and non-UTF-8 paths are omitted and downgrade to
  `trackedOnly`. Restore leaves omitted paths alone.
- Restore rejects a workspace containing changed non-UTF-8 paths before mutating
  anything. Capture records such paths as omissions rather than lossy-converting
  them.
- `trackedOnly` still allows file restore. It restores the tracked tree plus every
  recorded untracked blob; omitted live values stay in place.
- The rewind entry point validates `expected_storage_turn_index` and
  `expected_catalog_revision` against the visible persisted history before
  restoring workspace files.
- `RecoveryRequired` can also be returned when the failure happened before any
  file mutation (for example a preflight error). It never fake-succeeds, but the UI
  should treat its `reason` as authoritative and not assume every listed
  `affected_files` path changed.
- `recovery_journals` returns an error if any journal in the session directory is
  corrupt. Keep the journal file for inspection rather than deleting user data.
- The result's `restored_files` reports writes only. Files removed by the
  checkpoint-tree diff are not listed; the UI should rely on the post-rewind
  workspace refresh, not `restored_files`, for a complete diff.
- A restore that fails partway leaves partial workspace state and writes a
  recovery journal. Do not delete the safety snapshot or the checkpoint index in
  response.
- `validate_session_id` rejects path separators, control characters, `.`/`..`,
  Windows reserved names, and trailing dot/space. It does not reject every
  Windows-invalid filename character; the host should keep session ids opaque and
  generated rather than accepting arbitrary user text.
- Safety snapshots and recovery journals are files under the host application
  data directory. Do not expose their paths to the webview as writable input.
