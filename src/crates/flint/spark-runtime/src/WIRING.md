# Wiring the M13 Spark runtime backend

This directory is self-contained. It deliberately does not edit `lib.rs`,
`Cargo.toml`, Tauri state, path resolution, or the product-operation table. This
document is the exact host work needed to compile and expose it.

## 1. Cargo features

In `src/crates/assembly/core/Cargo.toml`:

```toml
[dependencies]
zip = { workspace = true, optional = true }
# rusqlite is already present as an optional dependency for local-storage.

[features]
flint-spark-runtime = ["dep:rusqlite", "dep:zip"]
```

`zip` resolves from the workspace entry (`4.6`, deflate only). `rusqlite` is
already pinned in this crate to `0.32` with `bundled`; do not add a second
version. Tests compile `tests.rs`, which uses real ZIP files and SQLite, so the
feature must be enabled for `cargo test -p openbitfun-core --features
flint-spark-runtime`.

## 2. Module declaration

In `src/crates/assembly/core/src/lib.rs`:

```rust
#[cfg(feature = "flint-spark-runtime")]
pub mod flint_spark_runtime;
```

Add the feature to the delivery profile that owns Sparks. Enabling it without
registering state and commands only carries dead code.

## 3. One Spark root

All four stores must use the **same real directory**:

```
<sparks_root>/<spark_id>/spark.db            SparkDbManager
<sparks_root>/<spark_id>/snapshots/          SparkSnapshotStore
<sparks_root>/<spark_id>/snapshot-blobs/     SparkSnapshotStore
<sparks_root>/<spark_id>/<source files>      bundle import/export
```

`SparkDbManager::new`, `SparkSnapshotStore::new`, and every import destination
take this root. `SparkSnapshotStore` refuses a `source_dir` that is not exactly
`canonicalize(<sparks_root>/<spark_id>)`, so do not pass a nested source folder.

There is no `sparks_dir()` in `path_manager.rs` today; only `miniapps_dir()`.
Add one migration/path-owner entry there (for example
`<user_data>/sparks`) and use it for all four stores. Do not derive it
independently in several places.

## 4. Host-owned state

```rust
let sparks_root = path_manager.sparks_dir();

app.manage(Arc::new(SparkDbManager::new(sparks_root.clone())));
app.manage(Arc::new(SparkSnapshotStore::new(sparks_root.clone())));
// Stateless; construct per call or keep as a field.
let exporter = SparkBundleExporter::default();
let importer = SparkBundleImporter::default();
```

`SparkDbManager` owns pooled `rusqlite::Connection`s keyed by Spark id.
`SparkSnapshotStore` owns a mutex around its index. Do not create a second
manager for the same root: two SQLite connection pools and two snapshot locks
defeat the isolation these types provide.

`FlintBusPermissionChecker` is per Spark instance and is rebuilt from the loaded
manifest (`from_declared(&manifest_permissions)` or
`from_permissions(&manifest.permissions)`).

## 5. Commands

Register `snake_case` Tauri commands with one structured request. Map
`SparkDbError`, `SparkSnapshotError`, `SparkBundleError`, and `FlintBusError` to
strings at the boundary; keep the typed error inside host logic.

```rust
#[tauri::command]
pub async fn spark_db_execute(
    state: State<'_, Arc<SparkDbManager>>,
    request: SparkDbExecuteRequest, // { sparkId, sql, params }
) -> Result<usize, String>;

#[tauri::command]
pub async fn spark_db_query(
    state: State<'_, Arc<SparkDbManager>>,
    request: SparkDbQueryRequest, // { sparkId, sql, params }
) -> Result<SparkQueryResult, String>;

#[tauri::command]
pub async fn spark_snapshot_list(
    state: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotListRequest, // { sparkId }
) -> Result<Vec<SparkSnapshotSummary>, String>;

#[tauri::command]
pub async fn spark_snapshot_capture(
    state: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotCaptureRequest, // { sparkId, reason }
) -> Result<SparkSnapshotVersion, String>;

#[tauri::command]
pub async fn spark_snapshot_rollback(
    state: State<'_, Arc<SparkSnapshotStore>>,
    request: SparkSnapshotRollbackRequest, // { sparkId, versionId }
) -> Result<SparkRollbackResult, String>;

#[tauri::command]
pub async fn spark_bundle_export(
    state: State<'_, Arc<SparkBundleExporter>>,
    request: SparkBundleExportRequest,
) -> Result<SparkBundleExportResult, String>;

#[tauri::command]
pub async fn spark_bundle_inspect(
    state: State<'_, Arc<SparkBundleImporter>>,
    request: SparkBundleInspectRequest, // { archivePath }
) -> Result<SparkImportReview, String>;

#[tauri::command]
pub async fn spark_bundle_import(
    state: State<'_, Arc<SparkBundleImporter>>,
    request: SparkBundleImportRequest, // { reviewId, approved }
) -> Result<SparkImportResult, String>;

#[tauri::command]
pub async fn spark_flint_bus_authorize(
    request: SparkFlintBusAuthorizeRequest, // { sparkId, capability }
) -> Result<FlintBusGrant, String>;
```

`spark_snapshot_capture` and `spark_snapshot_rollback` must derive `source_dir`
from the server-side Spark root, never from the request. `spark_db_*` should
resolve the Spark's manifest permissions and require `db` before calling the
manager. The manager enforces SQL policy and per-Spark files, not capability
authorization.

`spark_bundle_import` must not accept a client-supplied
`SparkImportReview`. Inspect the archive on the server, persist the review under
a server-issued id (or re-inspect in the same command), then accept only
`{ reviewId, approved }`. A webview can otherwise fabricate a manifest,
permission list, archive hash, or file list.

## 6. Bundle flow

Export:

1. The user picks an archive path outside the Spark source tree. The exporter
   rejects an archive whose canonical parent is inside the canonical source.
2. Build `SparkBundleExportRequest` from the installed Spark metadata.
3. Write to a temporary `.spark` and atomically replace the destination.
4. User data is stripped, not exported: `spark.db*`, `storage.json`,
   `state.json`, `.env*`, secrets/credentials/cookies, caches, `.git`,
   `node_modules`, `snapshots`, and `snapshot-blobs`.

Import:

1. `inspect` validates the ZIP, manifest, paths, sizes, symlinks, duplicate and
   file/parent conflicts, and user-data entries; it returns a review.
2. Show every `permissions` entry and require approval of **all** declared
   permissions. `import` rejects partial approval.
3. Compute the destination as `canonicalize(<sparks_root>)/<review.manifest.id>`,
   verify the parent is the real Spark root, and call `import`.
4. If the destination already exists and is non-empty, ask the user; the importer
   refuses it. It removes only an existing empty real directory immediately
   before the staging rename.

Import installs only files present in the reviewed review, not arbitrary extra
entries in the archive. Re-inspect a changed archive; `import` re-hashes it and
returns `HashMismatch`, but a host that keeps a stale review for a different file
must not treat that as a valid install.

## 7. Snapshot flow

- Capture before a mutating generation/edit and label the reason (`pre-edit`,
  `pre-rollback`, etc.). The index keeps the newest 50 versions.
- Rollback captures a safety version before changing files. Capture deduplicates
  by content hash and returns the newest matching version, so the returned
  `safety_version_id` keeps that version's original reason and may equal the
  target or an older `pre-edit` version instead of a fresh `pre-rollback` row.
- On a mid-restore failure the error carries no safety id; list versions and
  surface the newest `pre-rollback` entry to the user. A retained safety version
  is the undo path even when its reason is not `pre-rollback`.
- Rollback never restores `spark.db`, user data, secrets, caches, or symlinks.
  It leaves omitted current paths (symlinks, oversized files) in place.
- Before removing current-only files, rollback verifies every existing removal
  parent is a real directory and repeats the check immediately before each
  unlink. Keep the Spark root non-attacker-writable; the check narrows, but does
  not eliminate, a concurrent swap window.
- Old blobs are retained after index eviction. There is no GC in this module;
  budget disk growth or add a host-owned collector.
- A corrupt snapshot index is quarantined and history restarts empty. Do not
  delete the quarantined file automatically.

## 8. Flint bus and permissions

Canonical manifest permissions:

```
fs, shell, net, flint.items, flint.workspace, db, schedule
```

Accepted legacy aliases: `storage`, `storage.read`, `storage.write`,
`filesystem.workspace`, `network`, `spark.flint.items`,
`spark.flint.workspace`, `spark.db`, `spark.schedule`.

`FlintBusCapability` wire strings are dotted, not camelCase: `items.read`,
`items.write`, `workspace.read`, `workspace.subscribe`, `schedule.run`.
Mapping to permissions:

| capability | permission |
|---|---|
| `items.read`, `items.write` | `flint.items` |
| `workspace.read`, `workspace.subscribe` | `flint.workspace` |
| `schedule.run` | `schedule` |

`clipboard.read`, `clipboard.write`, and `notifications` are **not** canonical
and are not aliases; they fail closed. If the legacy frontend still sends them,
the host must migrate them to a real permission or reject them explicitly.

The bus checker does not gate `fs`, `shell`, `net`, `db`, or `schedule` tool
execution by itself; call `has_permission` or `check` before invoking those
capabilities. Do not add a broad `fs` grant just because a manifest declares a
narrow legacy alias.

## 9. Database caveats

- SQL is parameterized only. `'`, `;`, comments, `ATTACH`, `DETACH`, `PRAGMA`,
  extension loading, file read/write functions, and raw transaction control are
  rejected. SQL string literals cannot be expressed; use `SparkSqlValue`
  parameters.
- `query` and `execute` both accept DDL and DML. A Spark can mutate its own
  database through either. Do not present `query` as read-only.
- Query limits: 64 columns, 1000 rows, 256 KiB per value, 4 MiB total. `truncated`
  reports a row cap, not a partial row.
- Text read from SQLite is converted with lossy UTF-8 for IPC. A database created
  outside this API with invalid UTF-8 text will round-trip replacement
  characters; do not use the wire value as a byte-exact backup.
- `transaction` holds the Spark connection mutex for the whole callback. Calling
  `manager.execute` or `manager.query` for the same Spark inside the callback
  deadlocks; use `SparkTransaction::execute` / `query`.
- `close` only drops the manager's pool entry; an `Arc` connection already handed
  out remains alive.
- The manager rejects a symlinked Spark directory and a symlinked/non-file
  `spark.db`, but not symlinked `spark.db-wal` / `spark.db-shm`. The host must
  keep the Spark root non-attacker-writable.

## 10. Remote scenarios

Sparks execute on the host that owns the Spark root. For remote workspace,
remote control, peer device mode, and detached dispatch, calls must run on that
host or return an explicit unsupported state. Do not silently write a bundle,
database, or snapshot on the controller while reporting success for a remote
Spark.

Every new desktop command needs one row in
`src/crates/contracts/product-domains/src/remote_surface/table.rs`, then run
`pnpm run capabilities:generate`. Use an audited stance, never `Unaudited`. For
peer device mode, source paths remain POSIX strings and are resolved on the peer.

## 11. Other contract notes

- Spark ids match `^[a-z0-9][a-z0-9._-]{0,63}$`, but also reject a trailing dot
  and Windows device names because the id becomes a directory. The frontend
  regex alone is not sufficient.
- The manifest's `entry` must exist in the imported file set.
- Export writes ZIP entries with mode `0644`; an executable source bit is not
  preserved on export. Import preserves an executable archive entry bit.
- `SparkBundleExporter::export` strips user data by path. `data/` and `secrets/`
  are stripped at the Spark root; `src/data/` is preserved. Secret-looking file
  names remain stripped at any depth.
- `SparkImportReview.archive_path` points at the inspected archive. Keep the
  review server-side; a client can otherwise swap the file (the hash check
  catches a swap, but the review still reflects a different installation).
- A snapshot content hash excludes omitted paths, so replacing a symlink with
  another symlink is not a new version. Use the file mtime or a host marker if
  that distinction matters.
- Snapshot rollback deletes files that did not exist in the target but were
  captured in the pre-rollback safety version. The safety version is the undo
  path; do not discard it until the user confirms.
- Bundle import removes an existing empty destination directory just before the
  staging rename. If the rename then fails, the empty directory is not restored;
  the failure cleanup never deletes a path it did not create.
