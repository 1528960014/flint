# Post-surgery wiring for `flint_mcp_orchestration`

The M12 core is deliberately a set of new files only: no `lib.rs`, `Cargo.toml`,
desktop, or CLI file was modified. Apply these steps during the integration pass.

## 1. Register the module

`src/crates/assembly/core/src/lib.rs`, immediately after the existing gate at
lines 31-33:

```rust
#[cfg(feature = "agent-runtime")]
pub mod flint_mcp_orchestration;
```

Same `agent-runtime` gate as `flint_items` / `flint_orchestration`. No new
dependencies: the module uses only `serde`, `serde_json`, `thiserror`, `uuid`,
`chrono`. `mod.rs` already gates `tests.rs` with `#[cfg(test)]`.

## 2. Desktop backend + server host

- Add `src/apps/desktop/src/api/flint_api/mcp.rs` with an
  `impl OrchestrationBackend` that delegates to the existing worker commands
  (`flint_worker_list` / `flint_worker_dispatch` / `flint_worker_steer` /
  `flint_worker_stop` in `flint_api/workers.rs`) and to `ItemStore`
  (`create` / `update` / `comment` / `close`). Map `WorkerStatus` 1:1; translate
  the store's optimistic-version failure into `McpToolError::version_conflict`.
- Build one provider per app:
  `Arc::new(FlintOrchestrationTools::new(backend).with_default_workspace_root(root))`.
- Stdio host: `McpServer::new(provider, token).serve(&mut StdioTransport::new(
  BufReader::new(std::io::stdin()), std::io::stdout()))` on a dedicated blocking
  thread (the dispatcher is synchronous by design).
- Loopback HTTP: reuse the same `McpServer`; route `POST /mcp` through
  `StreamableHttpFraming::handle_request(&server, body)` and require
  `Authorization: Bearer <token>`. Bind `127.0.0.1` only.
- Any new Tauri command needs a row in
  `src/crates/contracts/product-domains/src/remote_surface/table.rs` plus
  `pnpm run capabilities:generate`; prefer reusing existing `flint_*` commands.

## 3. ACP harness injection

- At session spawn: `let token = generate_session_token();` then
  `build_injection(InjectionRequest::new(harness, workspace_root).with_token(token))?`.
- Flint/Antigravity are `EnvOnly`: call `injection.apply_to_env(&mut child_env)`.
- Claude Code / Omp / Codex / OpenCode: write `injection.render_config()` to
  `workspace_root/<injection.config_path>` (create `.omp/`; merge into an
  existing `opencode.json` instead of overwriting unrelated keys).
- Never put the token in argv; `InjectionError` must surface as a visible
  dialog/CLI error. Non-loopback HTTP and relative/traversing workspace roots are
  refused by construction.

## 4. CLI fallback

- Add `src/apps/cli/src/flint_mcp.rs`: parse argv into
  `FlintCliCall { command, args, format }`, then
  `let (code, text) = call_and_render(&tools, &call);` print `text`, exit `code`.
- Construct the same backend as the desktop host (same SQLite item store and
  worker supervisor). Do not re-implement validation in the CLI.

## Verification after wiring

`cargo test -p openbitfun-core --features agent-runtime flint_mcp_orchestration`

Until `lib.rs` is wired, rust-analyzer reports `unlinked-file` for these files;
that is expected and is why the M12 core task could not compile them.
