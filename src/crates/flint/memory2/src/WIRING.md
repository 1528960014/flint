# Flint Memory 2.0 host wiring

This module is deliberately **not linked** from `src/crates/assembly/core/src/lib.rs` yet.
It is a self-contained Rust core slice. Adding the module to the host requires the edits
below; none of them are applied in this change.

## Enablement

Add one line to `src/crates/assembly/core/src/lib.rs`:

```rust
pub mod flint_memory2;
```

Add this feature to `src/crates/assembly/core/Cargo.toml` in the `[features]` table:

```toml
flint-memory2 = [
    "dep:reqwest",
    "reqwest/rustls-no-provider",
    "dep:rusqlite",
    "openbitfun-services-core/credential-vault",
    "openbitfun-services-core/session-git",
    "openbitfun-services-core/tls-provider",
]
```

`rusqlite` is declared with the `bundled` feature, which compiles SQLite with
`SQLITE_ENABLE_FTS5`; do not add a separate FTS feature. `session-git` already
pulls `local-storage`, including the `tokio/rt` needed by `spawn_blocking`.
`tls-provider` installs the ring provider that `embedding.rs` requires before it
builds a provider-neutral reqwest client.

## Tauri command layer

The Web UI calls these command names from
`src/web-ui/src/features/memory-workbench/memoryWorkbenchApi.ts`. Every command
must take one structured `request` field. Resolve the current workspace,
assistant, and session on the executing host, then construct a fresh engine per
request with `MemoryEngine::open` or `open_for_view`.

| Command | Request | Engine call | Response |
|---|---|---|---|
| `memory_workbench_list` | `{ request: { scope?, includeSuperseded? } }` | `list(request)` | `MemoryWorkbenchSnapshot` |
| `memory_workbench_update_entry` | `{ request: { id, patch } }` | `update_entry(&id, patch)` | `MemoryEntry` |
| `memory_workbench_forget_entry` | `{ request: { id } }` | `forget(&id)` | `bool` |
| `memory_workbench_consolidation_diff` | `{ request: {} }` | `consolidation_diff(None)` | `Option<MemoryConsolidationDiff>` |
| `memory_workbench_rollback_consolidation` | `{ request: { commitId } }` | `rollback_consolidation(&commit_id)` | `MemoryRollbackResult` |
| `memory_cloud_embedding_get_config` | `{ request: {} }` | `cloud_embedding_config()` | `CloudEmbeddingConfigView` |
| `memory_cloud_embedding_set_config` | `{ request: { config } }` | `set_cloud_embedding_config(config)` | `CloudEmbeddingConfigView` |
| `memory_cloud_embedding_test` | `{ request: { endpoint, model, apiKey? } }` | `test_cloud_embedding(request)` | `CloudEmbeddingTestResult` |

Command-specific contracts:

- `list`: the Web UI omits `scope` for "all"; it never sends the literal
  `"all"`. Do not map `"all"` into `MemoryScope`; omit it. Session is not
  workbench-visible and is never returned by this command.
- `update`: `patch` is `MemoryEntryPatch`, with one or more of
  `title`, `text`, `durability`, `pinned`. An empty patch is an error.
  Imported entries (`source` `"AGENTS.md"` or `"SOUL.md"`) are read-only for
  `update` and return `ReadOnlySource`; forgetting them is allowed and writes a
  ledger tombstone so re-import does not restore them.
- `forget`: `false` means the id did not exist; it is not an error.
- `consolidation_diff`: return JSON `null` when no consolidation has been
  recorded, or when the recorded snapshot is not present in any configured
  snapshot scope. Do not invent an empty diff.
- `rollback`: only commits created by consolidation are accepted. Passing an
  arbitrary commit id is refused before any revert. Rollback creates a new
  append-only commit and never rewrites history.
- `set config`: `apiKey` omitted preserves the existing secret; an empty string
  removes it. The API key is never written to `config.json`.
- `test`: the backend probe timeout is 1500 ms and the Web UI gives up at
  2000 ms. Return `ok: false` for an HTTP rejection; transport and configuration
  failures stay command errors.

Suggested request wrappers (they mirror the frontend shapes):

```rust
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUpdateEntryRequest {
    pub id: String,
    pub patch: flint_memory2::types::MemoryEntryPatch,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryForgetEntryRequest {
    pub id: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryRollbackRequest {
    pub commit_id: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemorySetEmbeddingConfigRequest {
    pub config: flint_memory2::types::CloudEmbeddingConfigWrite,
}
```

`MemoryListOptions`, `CloudEmbeddingTestRequest`, and the response DTOs already
use the exact camelCase wire shape expected by the frontend.

## Roots and path ownership

Use `MemoryEngine::default_roots` when the host is the machine that owns the
files:

- Global: `<product_home_dir>/memory`
- Project: `<workspace>/<hidden_data_directory>/memory`, with the workspace
  separately recorded so `AGENTS.md` can be imported
- Assistant: `PathManager::resolve_assistant_workspace_dir(assistant_id, None)`
- Session: `<product_home_dir>/memory/sessions/<sanitized session id>`

`default_roots` depends on the ambient `PathManager` in
`crate::infrastructure`. That is correct for a local desktop host, but not for a
remote workspace, peer-device controller, or detached dispatch controller. Those
paths must construct explicit `MemoryRoots` from paths on the **executing host**
and call `MemoryEngine::open` directly. Never reuse a controller-side path.

The derived index is one SQLite database at
`<global root>/.index/memory2.sqlite3`; all scopes and sessions share it. Rows
carry a SHA-256 `scope_key` of the canonical concrete root, so equal scope names
from different workspaces never mix. The key is what isolates siblings, not the
scope enum alone.

## Markdown and derived state

Markdown is authoritative. `MEMORY.md` and `topics/*.md` contain one fact line
per memory with an invisible `<!-- flint:{...} -->` trailer. The SQLite index,
FTS postings, embeddings, and access counters are derived and replaceable.
`reindex` repairs only the roots in the current scan and leaves other
workspaces and sessions intact.

`ensure_layout` seeds `.gitignore` and creates `topics/`; `MEMORY.md` is created
lazily. Imported project `AGENTS.md` and assistant `SOUL.md` bullets are copied
one-way at explicit import or consolidation time, never mirrored continuously.

## MCP tools

Register the three specs returned by `mcp_tools::tool_specs()`:
`memory_search`, `memory_remember`, and `memory_forget`. Each spec exposes its
JSON input schema through `MemoryToolSpec { name, description, input_schema }`.

Dispatch with:

```rust
let value = mcp_tools::handle_tool_call(&engine, name, &arguments).await?;
```

The handler rejects unknown tools, unknown arguments, and wrong argument types.
Do not pre-validate and then also pass the raw object; call the handler once so
the schema and the runtime validation cannot diverge. `memory_remember` never
accepts a `source` field from the model, so a model cannot mark its own entry as
an imported read-only fact.

## Snapshots

Baseline creation uses
`openbitfun_services_core::session::ensure_memory_workspace_git_baseline`
(libgit2, deterministic identity, idempotent). Commit, diff, and revert use the
`git` CLI through `process_manager`; `openbitfun-core` does not link `git2`
directly. A host without a `git` executable keeps Markdown memory working but
degrades consolidation and rollback with `SnapshotUnavailable` or a command
error.

Each snapshot-capable scope owns a repository at `<scope root>/.git`. Session
has no snapshots. Consolidation first commits pending facts as
`Memory consolidation input`, then writes the consolidation commit. Rollback is
`git revert --no-commit` plus a new commit. A stale `REVERT_HEAD` from a crash is
aborted before the next history operation.

Assistant snapshots version the assistant workspace, not only a memory
subdirectory, because the assistant root is the persona workspace and `SOUL.md`
is a sibling file. That assumes the assistant root is dedicated app data.

## Concurrency and failure semantics

`MEMORY_WRITE_LOCK` serializes Markdown writes, consolidation, rollback, and
config writes inside one process. Hosts open an engine per request, so the lock
is process-wide rather than engine-wide. Cross-process writers are **not**
serialized by this lock; a second process can still see git index-lock errors or
race a derived-index sync. Do not claim concurrent multi-process editing is
corruption-proof.

Authoritative success is not rolled back because derived state failed. A
successful Markdown write or git commit remains successful if the index refresh
or consolidation metadata write fails; those failures are logged. Read paths
prefer Markdown when the index is degraded.

`config.json` with malformed JSON is never overwritten: settings writes fail,
reads keep cloud embeddings disabled, and the file is left for the user to
repair. A malformed `imports.json` makes import and forget fail rather than
resetting the ledger. A missing or unreadable credential is a normal "no key"
state, not data loss.

## Embeddings

Cloud embedding defaults to disabled. Settings live in `config.json` without the
secret; the key lives in the credential vault under
`cloud-embedding-api-key`. The normalized endpoint, model, and dimensions form
the fingerprint. A fingerprint change clears all stored vectors before any new
vector is written. Stored vectors are additionally filtered by the current
entry content hash, so a stale vector cannot rank after a partial refresh.

The provider speaks the OpenAI `/embeddings` shape, batches up to the configured
size, validates all-or-none response indices and their permutation, and treats
transport, rejection, and malformed responses as retrieval degradation. Keyword
retrieval still answers. RRF fusion is used only when both keyword and semantic
lists are non-empty; otherwise the available list is ranked on its own scale.

## Known limitations to surface, not hide

- `MemoryEngine::open` fails if the derived SQLite index cannot be opened or
  synced. The workbench `list` path itself tolerates a refresh failure, but
  callers that need search still require a usable index.
- A consolidation commit failure can leave uncommitted Markdown changes in the
  snapshot repository.
- Imported facts removed from their source bullet are not automatically deleted
  from memory. Only an explicit forget or a new import reconciliation removes
  them.
- `last_consolidation` is one global index record, not keyed by root. Switching
  workspaces can suppress another workspace's stored diff.
- The embedding fingerprint is shared by the whole index, so engines configured
  with different endpoints clear each other's vectors.
- Semantic candidates are capped at the latest 400 rows by `updated_at`;
  `embed_pending` refreshes at most 64 rows per search.
- Index rows for a workspace or session whose root disappears are not
  garbage-collected. They are harmless because lookups require a current
  `scope_key`, but they accumulate.
- A workspace/session rename changes the canonical root key and leaves the old
  key's rows behind.
- Windows reserved names are sanitized for topic files and session directories,
  including reserved names with extensions. Session directory names remain
  case-sensitive on a case-insensitive filesystem; ids that differ only by case
  can collide.
- `embed_batch` reads an unbounded successful response body. A malicious or
  broken provider can still consume memory; the timeout is the only bound.
- With `dimensions: None` (auto), a provider that changes its output dimension
  while keeping the same model name keeps the same fingerprint. Old vectors stay
  stored; cosine similarity rejects length mismatches, but they are not
  re-embedded until the entry text changes.
- A stale scan racing a concurrent write can temporarily drop a row from the
  shared index until the next sync. Authoritative Markdown is unaffected.

## Verification status

This slice was syntax-checked with `ast-grep` only. It has not been compiled and
its tests have not been run, because the working agreement for this branch
forbids any Rust build/test/format command. Run the module tests and the core
package check in the host integration change.
