# Flint Playbook & Open-Source Portal

Flint Playbook is the bilingual (`zh-CN` / `en-US`) open-source showcase and user handbook for **Flint Desktop** (`Electron + Rust flint-daemon`). The built site serves its capability catalog and assets from the same origin; neither it nor in-app Global Search depends on any upstream cloud website.

It consumes `../docs/interactive-capabilities/capabilities.json`, generated from `../src/shared/interactive-capabilities/catalog.json` via `pnpm run capabilities:generate` — sharing the same semantic source of truth as in-app Global Search (`⌘K`) and agent control tools while showcasing Flint's flagship capabilities:

- **Electron + Rust `flint-daemon` Architecture** — Sandboxed Chromium desktop shell + host-agnostic Rust sidecar over NDJSON JSON-RPC 2.0 (`stdio`), powering both `src/web-ui` and `src/web-ui-next`.
- **Super-Agent L2 / L1 / L0 Orchestration Canvas** — Chief-of-Staff supervision, persistent L1 assistants, and isolated Git worktree L0 workers backed by the `flint-items` ledger.
- **Collab Room + Native Dual Dot MCP 2.0 Bridge** — End-to-end encrypted multi-host human + AI rooms (`Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM`) over stateless zero-DB blind relay (`/v2/room`) plus local MCP webhook bridge for cloud ChatGPT Dots (`Dot-1` Builder / `Dot-2` Reviewer).
- **Four Prism Optical Flagship Themes** — `flint-prism-obsidian`, `flint-prism-warm`, `flint-prism-crystal`, `flint-prism-alabaster` with dual-state optical surfaces (`reducedBlur` crisp solid default + frosted optical glass).
- **Memory 2.0 (Markdown-First Persistent Memory)** — Crash-safe scoped Markdown truth (`global`, `project`, `assistant`, `session`, `room`) with rebuildable local SQLite FTS5 indexing and opt-in hybrid vector search.

## Architecture & UX Highlights

- **Flagship Pillars & Task-Oriented Directory**: Pairs a flagship architecture showcase strip with a 4-step Quick Start path, real-world workflow scenarios, and pedagogical directory groups.
- **Additive Playbook Schema Support**: Consumes optional `catalog.playbook` (`hero`, `gettingStarted`, `scenarios`, `directoryGroups`), per-capability guide metadata (`directoryGroupId`, `order`, `entryPathZh/En`, `shortcut`, `highlightsZh/En`, `scenariosZh/En`, `tipsZh/En`, `relatedIds`), and per-item `descriptionZh/En`, with built-in fallbacks when fields are omitted.
- **In-Page Quick Jump (`⌘K` / `Ctrl+K`)**: Opens an instant bilingual search modal from any page without losing reading context, and deep-links matched sub-capabilities (`?focus=<itemId>#item-<itemId>`).
- **Canonical Theme Governance**: Consumes `@openbitfun/design-tokens` and `@openbitfun/theme-openbitfun` (`System`, `Light`, `Dark`) with zero raw color literals or token fallbacks.

## Commands

```bash
pnpm run capabilities:generate
pnpm --dir website run dev
pnpm --dir website run test
pnpm --dir website run build
```

## Immutable Release Deployment

Every build emits `dist/release.json` containing an immutable `releaseId` hashed from the catalog digest, website sources, design tokens, theme CSS, and brand assets. Deploy each `dist/` output into an immutable `releases/<releaseId>/` directory and atomically repoint the `current` symlink.
