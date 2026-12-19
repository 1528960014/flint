# Flint Memory 2.0 host wiring

Memory 2.0 is a standalone Rust crate. Native hosts use `flint_memory2`
directly; the legacy desktop host can continue using the assembly re-export.
The crate owns Markdown, its derived SQLite index, and the one-shot maintenance
operations. Host path resolution, scheduling, model selection and events stay
with the executing host. See [One-shot maintenance](#one-shot-maintenance-native-hosts)
for the native supervisor contract.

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

Keep `limit` and `text` in the advertised schemas. At an adapter boundary that
validates its own schema, call `mcp_tools::normalize_tool_arguments` **before**
validation: `top_k`/`topK` become `limit`; `content`/`body`/`fact`/`memory`
become `text`. A present canonical key always wins, even when invalid.

The handler rejects unknown tools, unknown arguments, and wrong argument types.
Do not pre-validate and then also pass the raw object; call the handler once so
the schema and the runtime validation cannot diverge. `memory_remember` never
accepts a `source` field from the model, so a model cannot mark its own entry as
an imported read-only fact.

## Snapshots

Baseline creation, commit, diff, and revert use the `git` CLI through the
cross-platform Flint host process helper. Existing Memory baselines from the
older libgit2 implementation remain readable. A host without a `git` executable keeps Markdown memory working but
degrades consolidation and rollback with `SnapshotUnavailable` or a command
error.

Each snapshot-capable scope owns a repository at `<scope root>/.git`. Session
has no snapshots. Consolidation first commits pending facts as
`Memory consolidation input`, then writes the consolidation commit. Rollback is
`git revert --no-commit` plus a new commit. A stale `REVERT_HEAD` from a crash is
aborted before the next history operation.

Explicit workbench snapshots retain the dedicated persona-workspace behavior
(including `SOUL.md`). Background maintenance stages only `MEMORY.md` and direct
`topics/*.md` files in a standalone Memory snapshot repository; it does not
consume unrelated staged changes or replace foreign/incomplete Git metadata.
Historical snapshots are not rewritten.

## One-shot maintenance (native hosts)

`flint_memory2::maintenance` has no Tauri dependency and does not start a timer.
The interactive Electron main process opts in with
`flint-daemon --stdio --memory2-maintenance`. Plain stdio, smoke/QA and explicit-store routers do not
start a digest supervisor. The daemon runs one immediate sweep, then checks
every 75 seconds. It resolves fast/economy/primary from the live ConfigStore
without giving the model tools; successful changes emit `flint-memory2://updated`.
Shutdown cancels pending model I/O and joins the loop. No install-time migration
or fixed cutover timestamp is needed.

On startup and subsequent supervisor ticks:

1. Supply a global `MemoryRoots` and `MaintenanceWorkspace` views for **local**
   workspace buckets, including legacy buckets that still hold sessions. Use
   host bucket resolution, not only a top-level session catalogue. The engine
   reads `<bucket>/<id>/metadata.json` and numbered turn files. Each view
   includes concrete memory roots and a Project or Assistant default scope.
   Never map a remote workspace path onto this host. When working across
   projects, use `MemoryEngine::roots_for_workspace_with_assistant_root` with
   the owning workspace store's explicit assistant path.
2. Implement `DigestModel::complete(system, transcript)` with a lightweight
   configured model. Pass UTC epoch milliseconds to
   `run_digest_sweep(&global, &workspaces, &model, now_ms)`. Its report counts
   successful checkpoints and writes, and identifies failed session IDs and
   stages. Do not publish transcripts or model responses on the event bus.
   Scheduling is class-aware: user main sessions always outrank delegated
   child sessions (`flint-delegation-*` / `subagent-*` or a `delegation`
   `sessionKind`/relationship label). While any user session is pending,
   delegated sessions consume at most one of the two slots per sweep; with no
   user backlog the delegated quota widens to the full tick. Failure backoff
   and cursor checkpoints are identical for both classes.
3. Call `run_consolidation_if_due(&global, &workspaces, now_ms)` even if no
   model is configured. Its result counts changed scopes. Run the synchronous
   `cleanup_empty_session_dirs(&global, SystemTime::now())` on a blocking
   thread; it removes only stale empty layouts in global memory's `sessions/`,
   never transcript directories. The host owns scheduling and event delivery.

Write-time indexing: `MemoryEngine::remember` fires a detached, 5-second-bounded
single-entry embedding right after the write lands (`promptly_embed_new_entry`).
It never blocks or fails the write, does not take `MEMORY_WRITE_LOCK`, and on
any failure the entry falls back to the newest-first background backfill. To
keep freshly remembered entries searchable before their vector exists, the
hybrid fusion mirrors the keyword rank of a no-vector FTS hit into the semantic
lane as an equivalent non-punishing baseline; entries that already carry a
vector are never compensated.

The legacy `.index/auto-digest-state.json` is reused in place.
`lastDigestedTurnIndex` is inclusive. Optional `pendingThroughTurnIndex`
pins the already eligible tail so the two-session throttle does not strand
work at the seven-day boundary. Discovery never advances the completion
cursor. Checkpoints follow filtering and successful persistence (including a
valid empty result); failed sessions back off for 15 minutes. Malformed state
is left intact. Digest and consolidation use the same nonblocking disk lease;
schedule them sequentially and retry contention on a later tick. Older shells
do not participate in the lease: do not run both supervisors on one root.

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

## Verification

Run `cargo test --locked --offline -p flint-memory2 -p flint-daemon-rpc`.
The daemon fixtures use isolated roots and a loopback model, not live user
conversations or provider credentials.
