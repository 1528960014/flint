# Flint Documentation

Project overview and quick setup: [English](../README.md) · [中文](../README.zh-CN.md) · [日本語](../README.ja.md).

Before contributing cross-layer changes, read [Contributing](../CONTRIBUTING.md) ([中文](../CONTRIBUTING_CN.md)) and the [repository guide](../AGENTS.md).

## Start Here

| Topic | Primary Document | What You Will Find |
| --- | --- | --- |
| **System Architecture** | [Flint Desktop Architecture](architecture/FLINT_ARCHITECTURE.md) | End-to-end Electron + Rust `flint-daemon` + Dual Frontend (`web-ui` & `web-ui-next`) + Multi-Engine + Super-Agent + Collab Room + Prism Themes + Memory 2.0 blueprint with Mermaid diagrams. |
| **Desktop Runtime Trace** | [Desktop Runtime Map](architecture/desktop-runtime.md) | Exact file-level path from Electron renderer → preload bridge → main IPC → NDJSON JSON-RPC (`stdio`) → Rust daemon handlers, Collab Room, and Spark trust boundaries. |
| **Developer Quickstart & Troubleshooting** | [Developer Quickstart & Troubleshooting](guides/developer-quickstart.md) | Verified source-build commands, two-terminal Electron dev loop, `flint-relay` startup, QA gates (`brand-scan`, `check-repo-hygiene`, `flint:gate`), and common failure remedies. |
| **Collab Room RFC** | [Collab Room Architecture](architecture/collab-room.md) | E2EE multi-host human + AI rooms (Ed25519/X25519/HKDF-SHA256/AES-256-GCM), stateless zero-DB blind relay (`/v2/room`), `MemoryFirewall`, and access tiers. |
| **Native Dual Dot Setup** | [Collab Room Dual Dot Bridge Guide](guides/collab-room-dot-setup.md) | Zero-infrastructure deployment for cloud ChatGPT Dots (`Dot-1` Builder / `Dot-2` Reviewer) via the built-in Collab-Dot MCP HTTP bridge, HMAC-SHA256 webhooks, and hop-limit breakers. |

## Current Desktop Architecture at a Glance

Start with [Desktop Runtime Map](architecture/desktop-runtime.md) and [Developer Quickstart](guides/developer-quickstart.md) for the two-terminal development loop. The [Electron shell guide](../src/apps/electron/README.md) covers shell-specific regression tools.

- **Which UI runs?** Electron's [renderer selector](../src/apps/electron/src/windows.ts) defaults to `src/web-ui` (the production workbench with four **Prism flagship themes**: `flint-prism-obsidian`, `flint-prism-warm`, `flint-prism-crystal`, `flint-prism-alabaster`). Passing `--ui-next` or setting `FLINT_UI_NEXT=1` opts into `src/web-ui-next` (React 19 + Tailwind v4 + Base UI + Zustand v5 + 20-Role `flint.skin` v1). Both tracks run on Electron; `legacy` here refers to the default renderer track, not Tauri.
- **Where is an operation implemented?** Follow the [preload bridge](../src/apps/electron/src/preload.ts) (`window.__FLINT_DESKTOP_HOST__`) to [Electron main](../src/apps/electron/src/main.ts). Main handles OS windowing, tray, and passive cards; [`FlintDaemonClient`](../src/apps/electron/src/daemonClient.ts) forwards Rust operations to `flint-daemon` as newline-delimited JSON-RPC 2.0 over `stdio`. Start at the [daemon RPC dispatcher](../src/crates/flint/daemon-rpc/src/lib.rs) to locate a handler.
- **Which commands target Electron?** Use the [Electron shell scripts](../src/apps/electron/package.json) (e.g., `pnpm --dir src/apps/electron run dev`, `pnpm run electron:dev:next`, `pnpm run electron:smoke:next`). Root `desktop:dev` and `desktop:build` still target the legacy [Tauri dev runner](../scripts/dev.cjs) and [Tauri builder](../scripts/desktop-tauri-build.mjs) during transition.

## Domain References

| Question | Where to look |
| --- | --- |
| Which layer owns a change? | [Product architecture](architecture/product-architecture.md) explains the 4+1 layering design; [Rust dependency boundaries](architecture/rust-build-dependency-boundaries.md) explains the crate rules. Check the [workspace manifest](../Cargo.toml) for active workspace members (including `flint-daemon-rpc`, `flint-kernel`, `flint-harness`, `flint-freehand`, `flint-super-agent`, `flint-memory2`, `flint-items`, `flint-mcp-orchestration`, `flint-collab-protocol`, `flint-collab-room`, `flint-mobile-protocol`, `flint-relay-server`). |
| How are session views restored? | [Session projection](architecture/session-projection.md) explains ordered replay and read fences; [FlowChat](../src/web-ui/src/flow_chat/) is the default renderer's implementation. |
| How do Collab Rooms & Dual Dot work? | [Collab Room RFC](architecture/collab-room.md) covers E2EE epoch keys, blind relay `/v2/room`, and `MemoryFirewall`; [Dual Dot Setup Guide](guides/collab-room-dot-setup.md) covers local MCP HTTP bridge endpoints, Cloudflare Tunnel / Caddy exposure, and Builder/Reviewer prompt templates. |
| How does Mobile E2EE pairing work? | [Mobile Protocol v1](mobile/protocol-v1.md), [Desktop Control RPC v1](mobile/desktop-control-rpc-v1.md), and the cross-language [Crypto v1 Golden Vectors](mobile/crypto-v1-vectors.json) verified by both Rust and TypeScript suites. |
| Where does a remote operation run? | [Workspace transport](architecture/remote-workspace-transport.md) describes file and process ownership; [Peer Device Mode](architecture/peer-device-mode.md) and [Detached Task Dispatch](architecture/detached-task-dispatch.md) cover cross-host workflows. The [remote surface contract](architecture/remote-surface-contract.md) defines routing policy. |
| How are themes and tokens governed? | [Theme token optimization](architecture/theme-token-optimization.md) covers token layering; Prism flagship themes live in `src/web-ui/src/infrastructure/appearance/` and `scripts/audit-appearance-contracts.mjs` enforces appearance contracts. |
| Where do translations belong? | [I18n architecture](architecture/i18n.md) and the [development guide](development/i18n.md) describe resource ownership; the [locale contract](../src/shared/i18n/contract/locales.json) defines IDs and fallbacks. |

## Roadmaps, Inventories and Release History

- The [Flint blueprint](flint-architecture-blueprint.md) records original milestones and notes on Items and Super-Agent dispatch. Design plans under `docs/plans/` ([Electron migration](plans/electron-shell-migration-plan.md), [kernel and harness](plans/flint-kernel-architecture-design.md), [next renderer](plans/web-ui-next-architecture.md)) capture historical architecture decisions; their counts and checklists are not live delivery status.
- The [interactive capabilities catalog](interactive-capabilities/README.md) is generated by [`generate-interactive-capabilities.mjs`](../scripts/generate-interactive-capabilities.mjs) and feeds the bilingual user handbook in [`website/`](../website/README.md).
- The [performance reports](performance/) record benchmark snapshots for specific revisions. Release automation and Electron packaging live in [`src/apps/electron/electron-builder.yml`](../src/apps/electron/electron-builder.yml) and [release guide](development/releasing.md).
