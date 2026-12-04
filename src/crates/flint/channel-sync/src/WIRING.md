# Channel sync wiring

Module owner: `src/crates/assembly/core/src/flint_channel_sync/`.
This module is self-contained; nothing outside it was edited.

## 1. Register the module

`src/crates/assembly/core/src/lib.rs`:

```rust
#[cfg(feature = "product-full")]
pub mod flint_channel_sync;
```

Why `product-full` today: the module uses the optional `serde_yaml`, `reqwest`
and `regex` slices, which `product-full` already enables; `sha2`, `hex`,
`chrono`, `uuid`, and `serde_json` are unconditional dependencies of the crate,
and `tempfile` is already a `[dev-dependencies]` entry.

Cleaner follow-up (optional, requires a Cargo edit):

```toml
flint-channel-sync = ["workspace-runtime", "dep:reqwest", "dep:serde_yaml", "agent-runtime"]
```

`agent-runtime` is only needed for `regex`. Do not add `toml`; Codex config is
merged line-by-line on purpose so the crate gains no new TOML dependency.

## 2. Desktop commands

Five commands, `snake_case`, one structured `request` each. The renderer payload
shapes are fixed by `src/web-ui/src/features/channel-sync/channelSyncApi.ts` and
must not be reshaped by the host.

```rust
#[tauri::command]
pub async fn flint_channel_sync_list_targets(
    state: State<'_, AppState>,
    request: ListTargetsRequest,           // renderer sends {}
) -> Result<ListTargetsResponse, String>

#[tauri::command]
pub async fn flint_channel_sync_fetch_models(
    state: State<'_, AppState>,
    request: FetchModelsRequest,           // flat: protocol, baseUrl, apiKey, timeoutMs
) -> Result<FetchModelsResponse, String>

#[tauri::command]
pub async fn flint_channel_sync_test_connection(
    state: State<'_, AppState>,
    request: TestConnectionRequest,        // flat: protocol, baseUrl, apiKey, modelId?, timeoutMs
) -> Result<ConnectionTestResult, String>

#[tauri::command]
pub async fn flint_channel_sync_preview(
    state: State<'_, AppState>,
    request: PreviewRequest,               // channel, selectedModelIds, targets
) -> Result<PreviewResponse, String>

#[tauri::command]
pub async fn flint_channel_sync_apply(
    state: State<'_, AppState>,
    request: ApplyRequest,                 // channel, selectedModelIds, targets, expectedPreviewHash?
) -> Result<ApplyResponse, String>
```

Implementation sketch:

```rust
let service = state.channel_sync(); // Arc<ChannelSyncService>, constructed once
let mut response = service.preview(request).await.map_err(|err| err.to_string())?;
Ok(response)
```

* `ChannelSyncService::new()` resolves `dirs::home_dir()`/`dirs::config_dir()`.
  Store it once (`Arc<ChannelSyncService>`); the model cache is an internal
  `Mutex` and must survive between `fetch_models` and `preview`/`apply`.
* `list_targets(Option<&ChannelDraft>)`: pass `request.channel.as_ref()`. The
  renderer sends `{}`, so Claude Code reports `filePath: null` and the renderer
  falls back to its own path computation.
* `fetch_models`/`apply` are `async`; `preview` is `async` (it may re-probe when
  the cache is cold).
* Error strings surface verbatim in the renderer. Keep them short; the module
  already redacts secrets and reduces parser errors to line numbers.
* `test_connection` returns `ConnectionTestResult` (not `Result`), including
  validation failures, because the renderer expects `{ok, latencyMs, ...}`.
* `ApplyResponse.flint_patch` is `#[serde(skip)]`; it never reaches the
  renderer.

### Flint registry side effect (required)

`flint` is not a file target. When `flint_patch` is `Some(patch)` after
`apply`, the desktop command must persist it through `ConfigService`:

```rust
if let Some(patch) = response.flint_patch.take() {
    let secret = request.channel.api_key.expose();
    let registered: HashSet<String> = /* ids of models whose metadata.flint_provider_id == patch.provider_id */;
    for mut model in patch.models {
        model.api_key = secret.to_string(); // patch itself is key-free
        let model_id = model.id.clone();
        if registered.contains(&model_id) {
            config
                .update_ai_model(&model_id, model)
                .await
                .map_err(|err| err.to_string())?;
        } else {
            config
                .add_ai_model(model)
                .await
                .map_err(|err| err.to_string())?;
        }
    }
}
```

Persist the channel identity (`patch.channel`, `patch.provider_id`) in the same
transaction, e.g. as metadata on each model (already present:
`flint_channel_id`, `flint_provider_id`). If only the secret changes, the model
ids are stable, so `update_ai_model` is the correct path.

## 3. Product Operation Registry rows

All five commands run against the controller's local ACP configuration files and
must not be proxied to a peer host:

| command | stance |
| --- | --- |
| `flint_channel_sync_list_targets` | `ControllerLocal` |
| `flint_channel_sync_fetch_models` | `ControllerLocal` |
| `flint_channel_sync_test_connection` | `ControllerLocal` |
| `flint_channel_sync_preview` | `ControllerLocal` |
| `flint_channel_sync_apply` | `ControllerLocal` |

Add the rows to
`src/crates/contracts/product-domains/src/remote_surface/table.rs`, then run
`pnpm run capabilities:generate`. Do not use `Unaudited`; do not add CLI peer
handlers. Remote workspaces are unsupported by design (the target files are
host-local), and the renderer already degrades to `host-unavailable` when a
command is missing.

## 4. Behaviour the integrator must not break

* **Claude Code path deviation.** This module writes
  `~/.flint/acp-profiles/claude-code/<provider>/settings.json` (the path in the
  task contract). The renderer's fallback constant is
  `~/.flint/claude-code/<provider>/settings.json`
  (`channelSyncAdapters.ts::resolveTargetFilePath`) and its test asserts that
  fallback. Host-returned `filePath` wins in `normalizeTargets`, so preview and
  apply display and write the same real file, but the two locations differ.
  If the renderer is treated as normative, change
  `ClaudeCodeProfileAdapter::root` to `.flint/claude-code`; nothing else depends
  on the segment.
* **YAML/TOML comments.** OMP (`serde_yaml` round-trip) loses comments and
  reformats the file. OpenCode/Claude keep JSON keys but rewrite formatting.
  Codex keeps every comment outside the managed
  `[model_providers.<provider>]` block and the top-level `model`/
  `model_provider` keys; the managed block is regenerated.
* **Codex key handling.** The generated provider uses
  `env_key = "FLINT_<PROVIDER>_API_KEY"`; Codex itself never stores the secret.
  The UI warns (`codex_env_key_required`). The desktop host may additionally set
  the variable for its own launches, but must not write the secret into
  `config.toml`.
* **Preview hash.** The renderer never sends `expectedPreviewHash` today. When
  absent, apply regenerates and re-plans; when present, a mismatch fails every
  requested target with `partialFailures[].errorCode == "stale_preview"` and
  writes nothing.
* **Model cache.** `fetch_models` carries no channel identity, so the cache key
  is `SHA-256(protocol, normalizedBaseUrl, apiKey)`, not the provider id. This
  lets `preview`/`apply` reuse the fetch made by the same panel session. A cold
  cache re-probes `/models`.
* **Apply is per-target and atomic.** Each file is written to a sibling
  `.{name}.{uuid8}.tmp`, fsynced, and renamed over the target; the previous bytes
  are copied to `{name}.{iso8601}.{uuid8}.bak` first. A failure removes the temp
  file and the backup and leaves the target untouched, then reports that target
  in `partialFailures`. The Flint target never has a backup.
* **Secrets.** `SecretString` redacts `Debug`/`Display`/`Serialize`; previews run
  through `redact_secrets` (known secret plus generic `api_key`/`Authorization`/
  query/bearer/sk-/ghp_ shapes); `ConnectionTestResult` messages are sanitized.
  Do not log `ChannelDraft` with a custom formatter, and do not add the channel
  secret to `ApplyResponse` or the Flint patch.

## 5. Tests

`cargo test -p openbitfun-core --features product-full flint_channel_sync`
(only in a slot where Cargo is available). Coverage:

* atomic replace rollback (injected rename failure) and backup contents,
* OMP merge preserving unrelated providers/top-level keys,
* Codex block replacement, env key, duplicate-table rejection,
* OpenCode/Claude deep merge preserving user keys,
* key-free Flint patch with stable model ids,
* preview redaction and `changed` stability across apply,
* missing-parent status vs auto-created Claude profile dirs.
