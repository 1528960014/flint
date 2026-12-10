# 燧石 · Flint Architecture Blueprint

> **Historical roadmap.** Offline startup and cross-engine parity are design goals here, not guarantees for every host. The later Items and Super-Agent notes describe individual workflows. For the current Electron shell, renderers and Rust daemon, see [Desktop runtime](architecture/desktop-runtime.md).

**燧石 · Flint** (`YunMengXue42/flint`) is a local-first, dual-engine AI engineering workspace derived from MIT-licensed OpenBitFun. Its goal is to strip away hosted platform lock-in, legacy migration debt, and non-engineering UI bloat while strengthening dual-engine execution, clean visual theming, and asynchronous multi-agent orchestration.

---

## Core Architectural Tenets

1. **Local-First by Default**: Desktop (`flint-desktop`, bundle `dev.yunmeng.flint`) and CLI (`flint`) run 100% offline on startup with isolated local state under the `flint` / `.flint` data namespace. No feature in the default workbench phones home to hosted identity, relay, or marketplace endpoints.
2. **Dual-Engine Parity**: Native Rust Agent Runtime turns and external Agent Client Protocol (ACP) turns share workspace context, file/git visibility, terminal access, and permission mediation without forcing one engine's internal loop onto the other.
3. **Strict Layer Ownership**: Rust workspace crates maintain downward-only dependencies (`Interfaces -> Assembly -> Adapters -> Services -> Execution -> Contracts`), keeping product logic platform-agnostic and host adapters thin.
4. **Focused Surface Budget**: Every shipped scene and dependency must earn its bundle and maintenance cost in daily software engineering workflows.

---

## Four-Stage Roadmap

```mermaid
flowchart LR
  M1["Stage 1 (M1)\nIdentity & Bloat Removal"] --> M2["Stage 2 (M2)\nTailwind v4 + ~20-Role Skin"]
  M2 --> M3["Stage 3 (M3)\nAntigravity agy acp Dual-Engine"]
  M3 --> M4["Stage 4 (M4)\nAsync Event-Driven Subagents"]
```

### Stage 1 (M1) — Product Identity & Full-Stack Bloat Removal Baseline

- **Product Identity (`products/flint/`)**: Deterministic build-time identity (`productId: "flint"`, `dataNamespace: "flint"`, `flint-desktop`, `flint`) as the default repository target.
- **Backend & Cloud Decoupling**:
  - Remove legacy 0.2.x migration crates (`data-tools`, `legacy-migration`, `legacy-migration-adapters`) and hosted MiniApp marketplace server crates (`miniapp-market-server`, `miniapp-market-service`).
  - Gate outbound cloud identity, relay, and marketplace URLs so startup and local workflows never contact external hosted services.
  - Freeze Remote Connect, Relay, and Peer Device UI entry points for v1.
- **5 Core Scene Groups + Settings**:
  1. **Workspace (`session`)**: Unified native + ACP coding and collaboration sessions, file viewer/editor, and overview landing.
  2. **Tasks (`todos`)**: Structured task board and turn plans.
  3. **Git (`git`)**: Diff inspection, staging, branch, and worktree workflows.
  4. **Terminal (`terminal`)**: Integrated PTY terminal sessions (retiring the duplicate `shell` scene).
  5. **Capabilities & Local Canvas (`agents`, `skills`, `ecosystem-compatibility`, `miniapps`, `pages`, `browser`)**: Local skill/agent management and local generative UI / MiniApp preview (retiring `profile`, `insights`, `assistant`, toy MiniApps, online marketplace views, and heavy GIS/map dependencies).

### Stage 2 (M2) — Tailwind CSS v4 + ~20-Role JSON Skin System

- **Tailwind v4 Foundation**: Migrate active workbench and scene layouts off sprawling per-component SCSS toward composable Tailwind v4 utilities backed by CSS custom properties.
- **~20-Role Semantic JSON Skin Schema**: Replace hundreds of ad-hoc color and surface variables with a compact, contrast-verified ~20-role JSON skin format covering canvas, surface elevations, borders, primary/secondary/muted ink, accent ramp, and semantic status tokens (info, success, warning, danger) in both light and dark modes.
- **Zero-Rebuild Skin Switching**: Load built-in and user-authored JSON skins at runtime with deterministic WCAG contrast validation and instant CSS variable projection across Web UI and local MiniApp/Canvas frames.

### Stage 3 (M3) — Antigravity (`agy acp`) & External ACP Dual-Engine Integration

- **First-Class `agy acp` Adapter**: Discover, launch, and supervise `agy acp` (alongside Claude Code, Codex, and OpenCode ACP agents) with automatic binary detection, workspace root binding, and clean process lifecycle management.
- **Unified Session & Permission Bridge**: Route interactive prompts, file diffs, terminal tool calls, and approval requests from `agy acp` into the same Flint session timeline and permission mailbox used by the native Rust runtime.
- **Cross-Engine Handoff**: Allow a workspace to pair native Rust fast-execution/tool sessions with `agy acp` deep-reasoning sessions over shared project artifacts and Git worktrees.

### Stage 4 (M4) — Async Event-Driven Subagents

- **Non-Blocking Subagent Dispatch**: Replace synchronous blocking subagent calls with durable, event-driven background subagent sessions that execute in parallel (optionally isolated in shared/branched Git worktrees).
- **Reactive Mailbox & Wakeup**: Coordinate parent and child agents through typed message mailboxes, completion/escalation events, and automatic parent turn resumption—eliminating busy-wait polling loops.
- **Observable Multi-Agent Graph**: Surface live subagent status, resource budgets, and artifact handoffs directly in the Workspace and Tasks scenes.

### Milestone 8 — Persistent Items and Desktop Orchestration

- The Flint CLI and Desktop share `flint_items.db` under the active product data directory. SQLite WAL permits concurrent readers and writers; updates carrying an expected version fail instead of overwriting newer edits. Items, links, and event history survive restarts.
- Native turns consume steering at a runtime step boundary. ACP turns use advertised `_session/steering` or Antigravity's concurrent prompt support. Other ACP clients prioritize steering at the next turn boundary without cancelling active work. Immediate steering and queued prompts are live host state, not durable jobs.
- Desktop workers run in separate sessions and can claim a Git worktree. Terminal worker outcomes are appended to the linked item's event history; the live worker list is not restored after a host restart.
- Orchestration is a local Desktop capability. Remote workspaces are rejected, CLI peer hosts do not implement the orchestration IPC, and Remote Connect and Detached Dispatch do not expose it.

### Super-Agent dispatch and review

- The Chief discussion composer keeps messages in the current view. Only the dispatch dialog starts missions. Write workers require a valid Git project before ledger rows are created; read-only dispatch does not require a Git project.
- Chief dispatch creates a receiving turn in the selected assistant's Native or ACP workspace. The ledger links the mission to that exact session and turn and marks unsettled delegations interrupted after a host restart. The receiving chat stays in normal assistant history; internal FlowChat subagents keep their parent-tool-card projection.
- The receiving turn and worker prompts carry the summary, completion criteria, and allowed and forbidden paths. Read-only worker roles inherit the assistant's ACP harness or configured engine, then the Chief's engine; these mandate instructions are not an ACP filesystem sandbox. Managed ACP and Native worktree sessions retain their project and execution-target bindings.
- The SQLite ledger claims queued attempts and writer slots in one transaction. New dispatches, approval, retry, recovery, and runtime exit all use the same runnable scan. Stopping a runtime does not free its writer slot before it exits; a replacement attempt takes over its predecessor's DAG dependencies without erasing history.
- A normal exit without an explicit handoff records a deliverable and approval together. An interrupted write worker can resume only in its verified isolated worktree, never in the project checkout.
- Approval claims are exclusive. The Desktop host serializes Git mutations by the repository's common Git directory and merges the reviewed source commit only into the recorded target ref. A changed source or target ref requires review. The ledger records the Git result separately from claim cleanup; interrupted approvals are surfaced for manual review rather than replayed. Discard remains a separate decision.
