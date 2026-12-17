# Flint Developer Quickstart & Troubleshooting Guide

> **Stack:** Electron Desktop Shell (`src/apps/electron`) + Rust Sidecar Daemon (`flint-daemon`) + Dual Renderer (`src/web-ui` & `src/web-ui-next`) + Collab Room Blind Relay (`flint-relay`).
> **Related docs:** [Documentation Index](../README.md) · [Flint Architecture](../architecture/FLINT_ARCHITECTURE.md) · [Desktop Runtime Map](../architecture/desktop-runtime.md) · [Collab Room Dual Dot Setup](collab-room-dot-setup.md) · [Contributing](../../CONTRIBUTING.md)

This guide collects the exact, verified commands from the repository root `package.json`, `src/apps/electron/package.json`, and `Cargo.toml` so new contributors can go from a fresh clone to a running Electron + Rust desktop loop and pass every repository quality gate.

---

## 1. Prerequisites

| Tool | Recommended / Required Version | Notes |
| --- | --- | --- |
| **Node.js** | `24 LTS` (minimum `>=22.12.0`) | Node 24 is recommended for `src/apps/electron` unit tests (`node tests/unit.mjs`). |
| **pnpm** | `10.15.0` (pinned in root `package.json`) | Activate via `corepack enable`. |
| **Rust toolchain** | Stable (`rustup`) | Platform C/C++ linker required (MSVC on Windows, Xcode CLT on macOS, `build-essential` + `cmake` + `pkg-config` on Linux). |

---

## 2. One-Time Setup & Building `flint-daemon`

Run from the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
node src/crates/flint/spark-runtime/src/builtin/assets/ppt-live/build-openbitfun.mjs
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

> **Why is `npm --prefix src/apps/electron install` separate?**
> `src/apps/electron` is a standalone Electron host package outside `pnpm-workspace.yaml`. Do not commit a `package-lock.json` inside `src/apps/electron` or the repo root.
>
> **One-step release daemon staging:** `pnpm --dir src/apps/electron run prepare:daemon` runs `node build-daemon.mjs --stage`, which prepares embedded Spark assets and builds/stages the release `flint-daemon` binary.

---

## 3. Two-Terminal Development Loop

Electron spawns `flint-daemon --stdio` automatically. Start **one** Vite server in Terminal 1, leave it running, then launch Electron in Terminal 2.

```mermaid
flowchart LR
    T1["Terminal 1: Vite Dev Server<br/>web-ui (:1422) or web-ui-next (:1423)"] -->|"HMR Origin"| E["Terminal 2: Electron Main<br/>(src/apps/electron)"]
    E <-->|"stdio · NDJSON JSON-RPC 2.0"| D["flint-daemon<br/>(auto-spawned child process)"]
    D -.->|"Optional"| R["flint-relay<br/>(/v1/tunnel & /v2/room)"]
```

### Option A: Default Production Workbench (`src/web-ui` · 4 Prism Flagship Themes)

```sh
# Terminal 1 — generate dev version metadata and start Vite
pnpm run generate-version:dev
pnpm run dev:web

# Terminal 2 — launch Electron pointing at the Vite origin printed in Terminal 1
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

### Option B: Next-Generation Renderer (`src/web-ui-next` · React 19 + Tailwind v4 + `flint.skin` v1)

```sh
# Terminal 1 — start web-ui-next Vite dev server (http://localhost:1423)
pnpm run dev:web-next

# Terminal 2 — build Electron bundle and launch with FLINT_UI_NEXT=1
pnpm run electron:dev:next
```

### Optional Companion Binaries

```sh
# Standalone zero-database blind relay for Mobile E2EE (/v1/tunnel) and Collab Room (/v2/room)
cargo run --locked -p flint-relay-server --bin flint-relay -- --bind 127.0.0.1:18791

# Native Rust Kernel/Harness CLI & ACP adapter
cargo run --locked -p flint-freehand -- --help

# Legacy Tauri host maintenance (requires Tauri v2 system prerequisites)
pnpm run desktop:dev
```

---

## 4. Verification & Quality Gates

All commands below match root `package.json` and `src/apps/electron/package.json`:

### Lightweight Static & Hygiene Gates (Fast, No Heavy Compile)

```sh
# Zero user-visible legacy brand leaks (must exit 0)
node scripts/qa/brand-scan.mjs

# Repository privacy, secret, and path hygiene check
node scripts/check-repo-hygiene.mjs

# Outbound host allowlist & release version consistency
pnpm run check:outbound-hosts
pnpm run release:version:check

# Appearance, typography, and color token contracts
pnpm run check:web:appearance
pnpm run theme:color-audit:website

# Diff whitespace / conflict marker sanity check
git diff --check
```

### Full Build, Type-Check & Test Suites (Run on Workstation / CI)

```sh
# Full Flint stabilization gate (static + frontend + Rust)
pnpm run flint:gate

# Frontend type-check and build
pnpm run type-check:web
pnpm run build:web

# Electron shell checks, unit tests, sandbox audit, and smoke test
pnpm --dir src/apps/electron run type-check
pnpm --dir src/apps/electron run test
pnpm --dir src/apps/electron run qa:sandbox
pnpm run electron:smoke:next

# Rust workspace lints and tests
pnpm run lint:rs
cargo test --locked -p flint-mobile-protocol -p flint-collab-protocol -p flint-collab-room
```

---

## 5. Packaging & Distribution Commands

Electron packaging uses `src/apps/electron/electron-builder.yml`:

| Target | Command |
| --- | --- |
| Unpacked directory smoke check | `pnpm --dir src/apps/electron run pack:dir` |
| Windows (NSIS + Portable) | `pnpm --dir src/apps/electron run dist:win` |
| macOS (DMG) | `pnpm --dir src/apps/electron run dist:mac` |
| Linux (AppImage) | `pnpm --dir src/apps/electron run dist:linux` |

---

## 6. Common Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| Electron fails to spawn `flint-daemon` | Daemon binary was not compiled yet, or lives in a custom Cargo `CARGO_TARGET_DIR`. | Run `cargo build --locked -p flint-daemon-rpc --bin flint-daemon`, or set `FLINT_DAEMON_BIN=/path/to/flint-daemon`. |
| `web-ui` dev boot complains about missing version metadata or Monaco assets | `postinstall` or dev version generator has not run after a clean checkout. | Run `pnpm run copy-assets` and `pnpm run generate-version:dev`. |
| Electron loads `web-ui` instead of `web-ui-next` (or vice versa) | Renderer precedence is `--ui-next`/`--ui-legacy` CLI flag > `FLINT_UI_NEXT` env var > saved `config/ui-track.json` > default `web-ui`. | Pass `--ui-next` / `--ui-legacy` explicitly or check `FLINT_UI_NEXT`. |
| RPC command returns `ok`, but UI never updates | Event streaming uses unsolicited `host/event` notifications over `stdio` separate from the JSON-RPC response. | Check `DaemonEventBus` emission in `src/crates/flint/daemon-rpc/` and subscription forwarding in `src/apps/electron/src/main.ts` and `preload.ts`. |
| `brand-scan.mjs` exits 1 | A user-visible prompt, tool string, locale, or title introduced a legacy brand string outside `scripts/qa/brand-allowlist.json`. | Replace user-facing copy with **Flint** and re-run `node scripts/qa/brand-scan.mjs` until `EXIT 0`. |
| Privacy guard CI flags a doc change | Added documentation contains a private LAN IP (e.g. `192.168.x.x`), personal home path, or non-FQDN machine alias. | Use RFC 5737 documentation IPs (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), `127.0.0.1`, and `example.com` domains. |
| Collab Room Dual Dot webhook fails or stops relaying | Expired `refreshBefore` subscription, `offlineAccessTier: "observe"`, or thread hit `max_hops` ping-pong limit (default 6). | See [Collab Room Dual Dot Troubleshooting](collab-room-dot-setup.md#4-常见问题与排错清单) or call `collab_reset_thread_hops`. |
