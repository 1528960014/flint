<div align="center">

**English** · [中文](README.zh-CN.md) · [日本語](README.ja.md)

<br />

<img src="assets/brand/exports/flint-app-icon.svg" alt="Flint Desktop" width="84" height="84" />

# 燧石 · Flint Desktop

**A local-first AI coding, multi-agent orchestration, and end-to-end encrypted collaborative desktop workbench powered by Electron + Rust `flint-daemon`.**

[![CI](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml)
[![Privacy Guard](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-2563eb?style=flat-square)](https://github.com/YunMengXue42/flint)

[Architecture](docs/architecture/FLINT_ARCHITECTURE.md) · [Collab Room](docs/architecture/collab-room.md) · [Dual Dot Bridge](docs/guides/collab-room-dot-setup.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

</div>

---

**Flint Desktop** is a local-first workbench for building software alongside AI agents—with zero mandatory Flint cloud account. Open local or SSH remote workspaces, run persistent resumable sessions across native Rust and external ACP engines, coordinate parallel multi-agent Git worktrees, collaborate across hosts in end-to-end encrypted Collab Rooms, and ship with strict security and privacy boundaries.

## Prism Flagship Themes

Flint pairs a unified semantic token architecture with **four Prism flagship themes** and dual-state optics (`reducedBlur` crisp solid mode by default, optional frosted glass mode):

| Theme ID | Mode | Visual Character |
| :--- | :---: | :--- |
| **`flint-prism-obsidian`** | Dark | Cool graphite obsidian with five-tier optical elevation, soft glare-free ink, and luminous ice-cobalt accents. |
| **`flint-prism-warm`** | Dark | Deep roasted espresso charcoal tuned for low-blue-light reading with warm terracotta-amber optics. |
| **`flint-prism-crystal`** | Light | Crisp alpine daylight canvas with glacier-mist sidebar, layered snow surfaces, and deep sapphire accents. |
| **`flint-prism-alabaster`** | Light | Clean archival gallery plaster paper with linen sidebar, warm espresso ink, and kiln-terracotta accents. |

> The next-generation renderer (`src/web-ui-next`, opt-in via `--ui-next`) also supports the 20-Role `flint.skin` v1 JSON theme engine and custom skin imports.

---

## Key Capabilities

- **Dual-Process Electron + Rust `flint-daemon` Architecture** — A sandboxed Chromium desktop shell (`src/apps/electron`) communicates over newline-delimited JSON-RPC 2.0 (`stdio`) with a standalone, host-agnostic Rust daemon (`flint-daemon`). Fast cold startup, hard process isolation, and decoupled dual frontend tracks (`src/web-ui` production workbench and `src/web-ui-next` React 19 + Tailwind v4 + Base UI + Zustand v5).
- **Multi-Engine Execution (Native Rust + ACP Bridge)** — Run turns on Flint's native Rust engine (`flint-kernel` + `flint-harness` + `flint-freehand`) with built-in tool presets, checkpoint rewind, and permission prompts, or connect external agents via the **Agent Client Protocol (ACP)** bridge: **Antigravity (`agy acp`), Codex, Claude Code, OMP, OpenCode, Cursor**, and custom ACP servers.
- **Super-Agent L2 / L1 / L0 Orchestration** — Supervise parallel engineering work across three isolated tiers: an **L2 Chief-of-Staff** (patrol, conflict alerts, unified approval gate, serial merge queue), persistent **L1 Assistants** with dedicated persona and scoped memory, and stateless **L0 Workers** (`researcher`, `coder`, `frontend`, `verifier`) executing in isolated Git worktrees backed by the durable **Items** work ledger (`flint-items`) and MCP orchestration server (`flint-mcp-orchestration`).
- **End-to-End Encrypted Collab Room + Native Dual Dot Bridge** — Multi-host human + AI rooms built on **Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM** over the stateless zero-database blind relay (`flint-relay-server` `/v2/room`, bounded ciphertext spool, owner-signed auth-tag rotation, zero plaintext knowledge). Built-in **Collab-Dot MCP HTTP Bridge** connects cloud ChatGPT Dots (e.g., `Dot-1` Builder & `Dot-2` Reviewer) with HMAC-SHA256 signed webhooks, hop-limit circuit breakers, and isolated credential storage.
- **Memory 2.0 (Markdown-First Persistent Memory)** — Stores durable knowledge as human-readable, crash-safe Markdown across scoped roots (`global`, `project`, `assistant`, `session`, and room-isolated `room`), indexed by a rebuildable local SQLite FTS5 engine with opt-in hybrid vector search (disabled by default).
- **Desktop-Native & Remote Workbench** — Non-focus-stealing **Passive Desktop Cards**, sandboxed **Spark** mini-apps with strict CSP and explicit permissions, **Voice Input** (offline `sherpa-onnx` + optional cloud STT), **SSH Remote Workspaces & Direct-TCPIP Port Forwarding**, integrated **Git / Diff / PTY Terminal**, Skills, and MCP tooling.

---

## System Architecture

```mermaid
flowchart TB
    subgraph Renderers["Sandboxed Renderers (Dual Track + Prism Themes)"]
        WebUI["web-ui (default)<br/>Production Workbench · 4 Prism Flagship Themes"]
        WebNext["web-ui-next (--ui-next)<br/>React 19 · Tailwind v4 · Base UI · Zustand v5"]
        Aux["Passive Desktop Cards &amp; Spark Surfaces"]
    end

    subgraph Electron["Electron Desktop Shell (src/apps/electron)"]
        Preload["Isolated Preload<br/>window.__FLINT_DESKTOP_HOST__"]
        Main["Electron Main<br/>Window Manager · IPC · Tray · Overlays"]
    end

    subgraph Daemon["Rust Core Sidecar — flint-daemon (src/crates/flint/daemon-rpc)"]
        RPC["NDJSON JSON-RPC 2.0 Router &amp; Event Bus"]
        Native["Native Engine<br/>flint-kernel · flint-harness · flint-freehand"]
        ACP["ACP Bridge (openbitfun-acp)<br/>Antigravity · Codex · Claude · OMP · OpenCode"]
        Orch["Super-Agent (L2 → L1 → L0)<br/>Items Ledger · MCP Orchestration"]
        Collab["Collab Room &amp; Dual Dot Bridge<br/>E2EE Journal · MemoryFirewall · MCP Webhook"]
        Mem["Memory 2.0<br/>Markdown Truth + SQLite FTS5 / Optional Vector"]
        Caps["Desktop &amp; Remote Services<br/>Spark · Voice · SSH · Git · PTY"]
    end

    subgraph Remote["Zero-Knowledge Blind Relay &amp; Cloud Connectors"]
        Relay["flint-relay-server (/v1/tunnel &amp; /v2/room)<br/>Stateless · Zero-DB · Ciphertext Ring Buffer"]
        Dots["External ChatGPT Dots (Dot-1 Builder / Dot-2 Reviewer)<br/>HTTPS Tunnel → Local Collab-Dot MCP Bridge"]
    end

    WebUI <--> Preload
    WebNext <--> Preload
    Aux <--> Main
    Preload <-->|"Electron IPC"| Main
    Main <-->|"stdio · NDJSON JSON-RPC 2.0"| RPC

    RPC --> Native
    RPC --> ACP
    RPC --> Orch
    RPC --> Collab
    RPC --> Mem
    RPC --> Caps

    Collab <==|"AES-256-GCM Ciphertext"|==> Relay
    Collab <-->|"HMAC-SHA256 + Bearer MCP"| Dots
```

Deep-dive documentation: **[Flint Desktop Architecture](docs/architecture/FLINT_ARCHITECTURE.md)** · **[Desktop Runtime Map](docs/architecture/desktop-runtime.md)** · **[Collab Room RFC](docs/architecture/collab-room.md)** · **[Dual Dot Setup Guide](docs/guides/collab-room-dot-setup.md)**.

---

## Quick Start (Develop from Source)

### Prerequisites

- **Node.js 24 LTS** (workspace minimum: `22.12.0`; Node 24 is recommended for the Electron Node unit test runner)
- **pnpm 10.15.0** (pinned via `packageManager` and managed via Corepack)
- **Stable Rust toolchain** (`rustup`) with your platform's native C/C++ linker (MSVC on Windows, Xcode Command Line Tools on macOS, `build-essential` + `cmake` + `pkg-config` on Linux)

### 1. Install dependencies & build `flint-daemon`

Run from the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
node src/crates/flint/spark-runtime/src/builtin/assets/ppt-live/build-openbitfun.mjs
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

> `src/apps/electron` is a standalone Electron package; root `pnpm install` does not install Electron itself. You can also run `node src/apps/electron/build-daemon.mjs --stage` to generate embedded Spark assets and build/stage the release daemon in one step.

### 2. Launch the desktop in development mode

Use two terminals at the repository root—keep Vite running in Terminal 1 and launch Electron in Terminal 2:

#### Default UI (`web-ui`)

```sh
# Terminal 1: generate dev version metadata and start web-ui Vite dev server
pnpm run generate-version:dev
pnpm run dev:web

# Terminal 2: start Electron pointing at the Vite origin printed in Terminal 1
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

#### Next-Generation UI (`web-ui-next`)

```sh
# Terminal 1: start web-ui-next Vite dev server (http://localhost:1423)
pnpm run dev:web-next

# Terminal 2: build & start Electron pointing at web-ui-next
pnpm run electron:dev:next
```

- Set `FLINT_DAEMON_BIN` if your compiled `flint-daemon` binary lives outside the standard Cargo target directory.
- To run the standalone blind WebSocket relay locally or on a VPS: `cargo run --locked -p flint-relay-server --bin flint-relay -- --bind 0.0.0.0:18791`.
- To test the standalone native CLI/ACP adapter: `cargo run -p flint-freehand -- --help`.
- For legacy Tauri host maintenance (`src/apps/desktop` + `src/web-ui`): install the [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) and run `pnpm run desktop:dev`.

---

## Testing, Remote Build & Quality Checks

> **Resource Tip for Thin Laptops:** Full Rust workspace compilation and heavy frontend suites can be memory-intensive on 16 GB laptops. You can offload `cargo test` / cross-compilation to a dedicated Linux build host over SSH or let GitHub Actions verify cross-platform matrices.

Run focused checks matching the layer you changed:

```sh
# Rust core, Collab Room, Relay & Daemon crates
cargo check --locked -p flint-daemon-rpc --bin flint-daemon
cargo test --locked -p flint-relay-server
cargo test --locked -p flint-collab-room -p flint-collab-protocol
cargo test --locked -p flint-kernel -p flint-harness -p flint-memory2 -p flint-super-agent -p flint-items

# Electron shell (TypeScript check, esbuild bundle, Node unit tests)
npm --prefix src/apps/electron run type-check
npm --prefix src/apps/electron run build
npm --prefix src/apps/electron test

# web-ui-next (type-check, Vitest, production build)
pnpm --dir src/web-ui-next run type-check
pnpm --dir src/web-ui-next run test
pnpm --dir src/web-ui-next run build
pnpm run electron:smoke:next

# Default web-ui
pnpm run check:web
pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts

# Privacy, outbound allowlist, GitHub CI config & repository hygiene
pnpm run check:repo-hygiene
pnpm run check:github-config
pnpm run product:check
node scripts/qa/outbound-allowlist-check.mjs
node scripts/qa/brand-scan.mjs
```

---

## Security Boundaries & Privacy Commitment

- **Local-First Storage & Room Memory Firewall:** Settings, session history, Items ledgers, and Memory 2.0 Markdown files live locally under Flint's storage roots (including `.flint`). Inside Collab Rooms, `MemoryAccessPolicy::RoomIsolated` physically isolates room context from your private `Global` and `Assistant` memories.
- **Zero-Trust Blind Relay & Isolated Dot Credentials:** `flint-relay-server` stores zero accounts and zero plaintext; room messages are end-to-end encrypted (`AES-256-GCM`) and owner-signed auth-tag rotations evict revoked peers immediately. Collab-Dot bridge secrets (`bearer_token`, `signing_secret`, `callback_url`) stay strictly in local `.flint/collab/dot_bridge.sqlite3` and never enter room events.
- **Transparent External Traffic:** Local storage does not make every turn offline. Hosted LLM providers, external ACP agents, MCP servers, and optional cloud STT or embedding models receive only the prompts, code, or audio you explicitly configure them to process. Memory 2.0 cloud embeddings are **off by default**, and API keys live in the OS credential vault rather than plain JSON files.
- **Sandboxed Execution Surface:** Electron workbench windows enforce Chromium sandboxing, `contextIsolation: true`, and `nodeIntegration: false`. Spark mini-apps run behind isolated origins, strict CSP, and explicit permission policies.
- **Automated Hygiene & Redline CI:** Every pull request is verified by [CI](.github/workflows/ci.yml), [Privacy Guard](.github/workflows/privacy.yml), and [Repository Object Sizes](.github/workflows/repository-size.yml)—guarding repository hygiene (`scripts/check-repo-hygiene.mjs`), static outbound allowlists (`scripts/qa/outbound-allowlist-check.mjs`, `scripts/qa/outbound-hosts-check.mjs`), brand compliance (`scripts/qa/brand-scan.mjs`), and public-example sanitization (`.github/workflows/checks/public_examples.py`).
- **Reporting Issues:** Scrub credentials, tokens, personal paths, and private session logs before filing public issues. Report security vulnerabilities privately via [SECURITY.md](SECURITY.md).

---

## Documentation & Contributing

- **[Flint Desktop Architecture](docs/architecture/FLINT_ARCHITECTURE.md)** — Full system overview, NDJSON IPC protocol, Super-Agent L2/L1/L0, and Memory 2.0 design
- **[Collab Room RFC](docs/architecture/collab-room.md)** & **[Dual Dot Setup Guide](docs/guides/collab-room-dot-setup.md)** — End-to-end encrypted multi-host collaboration and native ChatGPT Dot bridge
- **[Desktop Runtime Map](docs/architecture/desktop-runtime.md)** — Process boundaries and code entry points
- **[Contributing Guide](CONTRIBUTING.md)** ([中文贡献指南](CONTRIBUTING_CN.md)) — Environment setup, directory tour, local verification, and PR workflow
- **[Repository Engineering Rules](AGENTS.md)** ([中文](AGENTS-CN.md)) — Layering conventions and verification discipline

---

## Attribution & License

Flint is derived from [OpenBitFun](https://github.com/openBitFun/OpenBitFun) and distributed under the [MIT License](LICENSE), retaining copyright notices for CWing and the Flint contributors. Third-party dependencies and bundled assets remain under their [respective licenses](THIRD_PARTY_NOTICES.md).
