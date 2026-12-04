**English** · [中文](README.zh-CN.md)

# 燧石 · Flint

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square)](https://github.com/YunMengXue42/flint)

**燧石 · Flint** is a clean, local-first, dual-engine AI agent workspace built with Rust and React/Tauri. It combines a persistent native Rust Agent Runtime with external Agent Client Protocol (ACP) engines—starting offline out of the box with zero mandatory cloud sign-in, zero telemetry phone-home, and isolated `.flint` local data storage.

## Design Principles

- **100% Local-First & Offline Ready**: Desktop (`flint-desktop`) and CLI (`flint`) start immediately on your machine with no cloud account requirement or background calls to hosted identity/marketplace servers.
- **Dual-Engine Execution**: Run sessions natively on the embedded Rust Agent Runtime (persistent context, session recovery, MCP, Skills, Hooks) or delegate seamlessly to external ACP agents (`agy acp`, Claude Code, Codex, OpenCode).
- **Focused Core Workbench**: Streamlined around essential engineering surfaces—Workspace Sessions, Task Board, Git, Terminal, Skills & Agents, Local MiniApp/Canvas runtime, and Settings—removing online marketplace bloat, cloud profile views, desktop pets, and toy apps.
- **Customizable Identity & Appearance**: Built on deterministic product assembly (`products/flint/`) and evolving toward a lightweight Tailwind v4 + ~20-role JSON skin architecture.

## Architecture Roadmap

See [`docs/flint-architecture-blueprint.md`](./docs/flint-architecture-blueprint.md) for the four-stage engineering roadmap:

1. **Stage 1 — Foundation & Diet (M1)**: `flint` product identity, offline cloud-auth decoupling, legacy migration & online marketplace removal, and scene/dependency pruning.
2. **Stage 2 — Tailwind v4 & ~20-Role JSON Skin System (M2)**: Consolidating legacy SCSS/token sprawl into a compact semantic theme schema.
3. **Stage 3 — First-Class Antigravity (`agy acp`) Dual-Engine Integration (M3)**: Unified session routing, tool/permission bridging, and capability negotiation across native Rust and ACP engines.
4. **Stage 4 — Async Event-Driven Subagents (M4)**: Non-blocking multi-agent orchestration with durable mailboxes and reactive wakeups.

## Getting Started from Source

### Prerequisites

- [Node.js](https://nodejs.org/) 22.12+
- [pnpm](https://pnpm.io/) 10.15+ (via Corepack)
- [Rust toolchain](https://rustup.rs/) (stable)
- [Tauri v2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS

### Development Commands

```bash
pnpm install
pnpm run product:check        # validate products/flint/product.jsonc & locales
pnpm run desktop:dev          # launch Flint Desktop with Vite HMR + Rust rebuild
pnpm run cli:dev              # run Flint CLI in development mode
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`AGENTS.md`](./AGENTS.md) for architecture boundaries and focused verification commands.

## Attribution & License

燧石 · Flint is derived from [OpenBitFun](https://github.com/openBitFun/OpenBitFun) under the [MIT License](./LICENSE) (`Copyright (c) 2026 CWing`). Third-party dependencies and bundled assets retain their respective licenses as documented in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
