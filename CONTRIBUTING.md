# Contributing to Flint Desktop

**English** · [中文](CONTRIBUTING_CN.md)

Thank you for helping build **Flint Desktop**! For a high-level overview, see the [English](README.md) or [Chinese](README.zh-CN.md) README. Before making cross-layer changes, read [Flint Desktop Architecture](docs/architecture/FLINT_ARCHITECTURE.md) and the [Desktop Runtime Map](docs/architecture/desktop-runtime.md).

This guide focuses on developing the modern **Electron + Rust `flint-daemon` + `web-ui-next` / `web-ui`** stack from source.

---

## 1. Development Environment Requirements

- **Git**
- **Node.js 24 LTS** (root `package.json` allows `>=22.12.0`, and Node 24 is recommended because `src/apps/electron` unit tests use native TypeScript execution and Node's built-in module mocks)
- **pnpm 10.15.0** (pinned by `packageManager` in root `package.json`; enable via `corepack enable`)
- **Stable Rust toolchain** (`rustup`) plus your platform's native C/C++ compiler and linker:
  - **Windows:** Visual Studio Build Tools (MSVC)
  - **macOS:** Xcode Command Line Tools
  - **Linux:** `build-essential`, `cmake`, `pkg-config`, plus your distribution's standard Chromium/Electron desktop libraries (WebKitGTK is **not** required for Electron)

### Install Dependencies & Build `flint-daemon`

Run from the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

- The [pnpm workspace](pnpm-workspace.yaml) covers `src/web-ui-next`, `src/web-ui`, `design-system`, and shared packages.
- `src/apps/electron` is a **standalone package** outside the pnpm workspace: root `pnpm install` does not install Electron. Do **not** commit a `package-lock.json` inside `src/apps/electron` or the repository root.

---

## 2. Repository Directory Tour

| Path | Responsibility |
| --- | --- |
| `src/apps/electron/` | Electron desktop host (`main.ts`, `preload.ts`, `windows.ts`, `daemonClient.ts`, `tray.ts`, `passiveDesktopCard.ts`, `notificationOverlay.ts`) |
| `src/web-ui-next/` | Next-generation React 19 + Tailwind CSS v4 + Base UI + Zustand v5 renderer (`--ui-next`, zero `@tauri-apps/*`, zero `.scss`) |
| `src/web-ui/` | Default production workbench renderer |
| `src/crates/flint/daemon-rpc/` | Standalone Rust sidecar binary `flint-daemon` (NDJSON JSON-RPC 2.0 over `stdio`, ACP bridge, voice runtime, SSH forwarding, Spark bridge) |
| `src/crates/flint/kernel/` | Native Rust agent turn engine (model/tool loop, session tree, steering queue, context compaction) |
| `src/crates/flint/harness/` | In-process tool & extension preset mounting for `flint-kernel` |
| `src/crates/flint/freehand/` | Standalone native CLI & ACP adapter over `flint-kernel` + `flint-harness` |
| `src/crates/flint/super-agent/` | L2 Chief / L1 Assistant / L0 Worker multi-agent orchestration, approval gate, and merge queue |
| `src/crates/flint/memory2/` | Markdown-first 4-scope persistent memory + rebuildable SQLite FTS5 / opt-in hybrid vector index |
| `src/crates/flint/items/` | Durable append-only task ledger with optimistic concurrency versioning |
| `src/crates/flint/mcp-orchestration/` | MCP server exposing orchestration, worker, item, memory, background job, and browser tools |
| `src/crates/flint/spark-runtime/` | Local Spark mini-app manifest, CSP, host dispatch, and permission policy |
| `src/crates/flint/channel-sync/` & `host-paths/` | Multi-ACP channel synchronization and confined host path abstractions |
| `src/crates/interfaces/acp/` | Agent Client Protocol (ACP) client used by `flint-daemon` |
| `src/crates/{assembly,contracts,execution,services,adapters}/` | Shared domain contracts, core runtime services, Git/terminal/SSH integrations, and AI adapters |
| `src/apps/desktop/` | Legacy Tauri v2 desktop host (maintained alongside `src/web-ui` during transition) |
| `products/flint/` | Flint product identity and customization manifest (`product.jsonc`) |
| `scripts/qa/` | Quality gates (`brand-scan.mjs`, `outbound-allowlist-check.mjs`, `outbound-hosts-check.mjs`, `electron-sandbox-verify.mjs`, `flint-gate.mjs`) |
| `docs/architecture/` | System design docs, including [FLINT_ARCHITECTURE.md](docs/architecture/FLINT_ARCHITECTURE.md) and [desktop-runtime.md](docs/architecture/desktop-runtime.md) |

---

## 3. Running Locally (Two-Terminal Dev Loop)

Run both terminals from the repository root. Start **one** Vite server in Terminal A, leave it running, then start Electron in Terminal B.

### Next-Generation Renderer (`src/web-ui-next`)

```sh
# Terminal A
pnpm run dev:web-next
```

```sh
# Terminal B (root shortcut sets FLINT_UI_NEXT=1 and FLINT_UI_NEXT_URL=http://localhost:1423)
pnpm run electron:dev:next
```

*(Equivalent explicit command for Terminal B: `pnpm exec cross-env FLINT_UI_NEXT_URL=http://localhost:1423 pnpm --dir src/apps/electron run dev --ui-next`.)*

### Default Renderer (`src/web-ui`)

```sh
# Terminal A
pnpm run generate-version:dev
pnpm run dev:web
```

```sh
# Terminal B (match the localhost origin printed by Vite)
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

### Runtime Notes

- **Track selection precedence:** `--ui-next` / `--ui-legacy` CLI flags override `FLINT_UI_NEXT`, which overrides the saved `config/ui-track.json` preference, falling back to `web-ui`.
- **Daemon lifecycle:** Electron automatically spawns `flint-daemon --stdio`; do **not** start a second daemon manually. If your Cargo build output is in a custom target directory, point `FLINT_DAEMON_BIN` to the compiled `flint-daemon` executable.
- **Hot reload scope:** Vite provides renderer HMR. After editing Electron `src/apps/electron/src/*.ts`, re-run the Terminal B command. After editing Rust code, rebuild `flint-daemon` and restart Electron.
- **Legacy Tauri loop:** Root `pnpm run desktop:dev` starts the legacy Tauri host (not Electron) and requires [Tauri v2 system prerequisites](https://v2.tauri.app/start/prerequisites/).

---

## 4. Local Testing & Verification Standards

Run focused checks matching the area you touched before opening a PR. Do not report a type-check alone as runtime or end-to-end verification.

| Area | Verification Commands |
| --- | --- |
| **`web-ui-next`** | `pnpm --dir src/web-ui-next run type-check`<br/>`pnpm --dir src/web-ui-next run lint`<br/>`pnpm --dir src/web-ui-next run test`<br/>`pnpm --dir src/web-ui-next run build` |
| **Electron shell** | `npm --prefix src/apps/electron run type-check`<br/>`npm --prefix src/apps/electron run build`<br/>`npm --prefix src/apps/electron test` *(Node built-in test runner)* |
| **Electron + Next smoke** | `pnpm run electron:smoke:next` *(builds `web-ui-next` + Electron and runs smoke regression)* |
| **Hermetic Electron/Daemon QA** | `npm --prefix src/apps/electron run qa:sandbox` *(isolated temp sandbox; never touches real user profile)* |
| **`flint-daemon` (Rust)** | `cargo check --locked -p flint-daemon-rpc --bin flint-daemon`<br/>`cargo test --locked -p flint-daemon-rpc` |
| **Flint core crates (Rust)** | `cargo test --locked -p flint-kernel -p flint-harness -p flint-freehand -p flint-memory2 -p flint-items -p flint-super-agent -p flint-mcp-orchestration -p flint-spark-runtime -p flint-host-paths -p flint-channel-sync` |
| **ACP client (Rust)** | `cargo test --locked -p openbitfun-acp --no-default-features --features client --lib` |
| **Default `web-ui`** | `pnpm --dir src/web-ui run type-check`<br/>`pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts` *(omit file path for full suite)* |
| **Privacy, brand & CI contracts** | `pnpm run product:check`<br/>`node scripts/check-repo-hygiene.mjs`<br/>`node scripts/qa/outbound-allowlist-check.mjs`<br/>`node scripts/qa/brand-scan.mjs`<br/>`git diff --check` |
| **Git object size guard** | `node scripts/check-git-object-sizes.mjs --base origin/main --head HEAD` |

CI enforces these layers via [`.github/workflows/ci.yml`](.github/workflows/ci.yml), [`.github/workflows/privacy.yml`](.github/workflows/privacy.yml), and [`.github/workflows/repository-size.yml`](.github/workflows/repository-size.yml).

---

## 5. Architecture & Coding Guidelines

Read [AGENTS.md](AGENTS.md) and the nearest module guide before making structural changes:

- **Respect process boundaries:** Keep OS/windowing operations in `src/apps/electron`, cross-process contracts typed and explicit, and reusable execution/storage logic inside Rust crates—never inside renderer components.
- **`web-ui-next` discipline:** Keep zero `@tauri-apps/*` imports and zero `.scss` files in `src/web-ui-next`; consume semantic `--flint-*` / Tailwind v4 tokens rather than hardcoded hex colors; keep heavy tools (Monaco, xterm, Mermaid, PDF.js, ECharts, KaTeX) lazily loaded.
- **Logs & localization:** Write diagnostic logs in clear, concise English. Route user-visible UI strings through i18n locale catalogs.
- **Backwards-compatible storage:** Preserve existing persisted formats (Memory 2.0 Markdown records, session trees, user settings) and session recovery guarantees.

---

## 6. Pull Request Workflow & Privacy Redlines

1. **Discuss large changes first:** Open an issue before starting large refactors or new user-facing workflows.
2. **Target `main`:** Keep each PR focused on a single purpose and branch from `main`.
3. **Use Conventional Commit titles:** e.g. `feat(web-ui-next): ...`, `fix(daemon-rpc): ...`, `docs(architecture): ...`, `ci: ...`, `refactor(super-agent): ...`, `test(electron): ...`.
4. **Complete the [PR template](.github/pull_request_template.md):**
   - Record exact commands run and their results, distinguishing verified vs skipped checks.
   - Attach **redacted** before/after screenshots or a short recording for visible UI changes.
   - If a PR is AI-assisted, review every line yourself and note the verification scope.
5. **Strict privacy & sanitization redlines:**
   - Never commit API keys, tokens, certificates, SSH aliases, private/internal hostnames, non-doc IP addresses, personal absolute paths, Memory 2.0 transcripts, or build artifacts.
   - Use repository-relative paths, `localhost`, or RFC 5737 documentation IPs (`192.0.2.x`, `198.51.100.x`, `203.0.113.x`) in docs and tests.
   - Report security vulnerabilities privately via [SECURITY.md](SECURITY.md).
6. **Binary & license hygiene:**
   - The Repository Object Sizes check rejects Git objects larger than **5 MiB** across intermediate commits as well as the final tree.
   - Ensure any new dependency is compatible with the [MIT License](LICENSE) and update [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) when required.
