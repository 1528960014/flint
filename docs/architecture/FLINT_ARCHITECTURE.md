# Flint Desktop Architecture

> **Scope:** Modern Flint Desktop runtime (`Electron + flint-daemon (Rust) + Dual Frontend + Prism Flagship Themes + Multi-Engine + Super-Agent + Collab Room Dual Dot + Memory 2.0`).
> **Companion guides:** [Desktop Runtime Map](desktop-runtime.md) · [Collab Room RFC](collab-room.md) · [Dual Dot Bridge Guide](../guides/collab-room-dot-setup.md) · [Developer Quickstart](../guides/developer-quickstart.md) · [Documentation Index](../README.md)

Flint Desktop is a local-first AI coding and multi-agent workbench built on a strict process-isolated split between a lightweight **Electron desktop host** (`src/apps/electron`), a **host-agnostic Rust sidecar daemon** (`flint-daemon` in `src/crates/flint/daemon-rpc`), and a **dual-track React renderer** (`src/web-ui` and the next-generation `src/web-ui-next`).

---

## 1. Design Principles

1. **Local-First, Zero Cloud Lock-In** — Workspaces, persistent sessions, Memory 2.0 facts, Super-Agent ledgers, and configuration live under Flint's local storage roots (including `.flint`). No Flint cloud account is required to run the workbench.
2. **Hard Process & Security Boundaries** — Renderers run in Chromium sandboxes (`contextIsolation: true`, `nodeIntegration: false`) and talk only to a narrowed `window.__FLINT_DESKTOP_HOST__` preload bridge. OS windowing stays in Electron main; all business logic, execution, Git, terminal, and storage live in Rust `flint-daemon`.
3. **Engine-Agnostic Execution** — Switching UI tracks (`web-ui` vs `web-ui-next`) never changes the execution backend, and switching session engines (Native Rust Kernel vs external ACP agents) never breaks the desktop host contract.
4. **Honest Contracts & Rebuildable Indexes** — Persistent user memory (Memory 2.0) uses human-readable Markdown as the single source of truth; SQLite FTS5 and optional vector indexes are derived and safely rebuildable.

---

## 2. High-Level System Architecture

```mermaid
flowchart TB
    subgraph UI["Presentation Layer (Sandboxed Chromium Renderers)"]
        WebNext["web-ui-next (--ui-next)<br/>React 19 · Tailwind v4 · Base UI · Zustand v5 · flint.skin v1"]
        WebLegacy["web-ui (default)<br/>Production Workbench · 4 Prism Flagship Themes"]
        Cards["Passive Desktop Cards &amp; Spark Windows<br/>Isolated Preload &amp; CSP"]
    end

    subgraph Host["Electron Desktop Host (src/apps/electron)"]
        Preload["Preload Bridge (preload.ts)<br/>window.__FLINT_DESKTOP_HOST__"]
        Main["Electron Main (main.ts)<br/>Window Manager · IPC · Tray · Overlays"]
        Client["FlintDaemonClient (daemonClient.ts)<br/>Process Lifecycle &amp; 64 MiB Frame Guard"]
    end

    subgraph Daemon["Rust Core Runtime — flint-daemon (src/crates/flint/daemon-rpc)"]
        RPC["NDJSON JSON-RPC 2.0 Router &amp; DaemonEventBus"]

        subgraph Engines["Multi-Engine Execution Layer"]
            Kernel["Native Engine<br/>flint-kernel + flint-harness + flint-freehand"]
            ACP["ACP Bridge (openbitfun-acp)<br/>Antigravity · Codex · Claude Code · OMP · OpenCode · Cursor"]
        end

        subgraph Orchestration["Orchestration, Collaboration &amp; Persistent Knowledge"]
            SuperAgent["Super-Agent (flint-super-agent)<br/>L2 Chief → L1 Assistants → L0 Workers"]
            Collab["Collab Room &amp; Dual Dot Bridge (flint-collab-room)<br/>E2EE Journal · MemoryFirewall · MCP 2.0 Webhook"]
            Memory2["Memory 2.0 (flint-memory2)<br/>Markdown Truth + SQLite FTS5 / Optional Vector"]
            Items["Durable Ledger &amp; MCP<br/>flint-items · flint-mcp-orchestration · flint-channel-sync"]
        end

        subgraph Capabilities["Desktop &amp; Remote Subsystems"]
            Spark["Spark Runtime<br/>Manifest · Host Dispatch · Permission Policy"]
            Voice["Voice Input Runtime<br/>sherpa-onnx Offline + Cloud STT"]
            Remote["SSH Remote Workspaces &amp; Mobile Gateway<br/>Direct-TCPIP (-W) · E2EE Pairing (flint-mobile-protocol)"]
            Tools["Workspace Services<br/>Git · Worktrees · PTY Terminal · Checkpoint · Slipwing"]
        end
    end

    subgraph External["Zero-Knowledge Blind Relay &amp; Cloud Connectors"]
        Relay["flint-relay-server (/v1/tunnel &amp; /v2/room)<br/>Stateless · Zero-DB · Bounded Ciphertext Ring Buffer"]
        Dots["Cloud ChatGPT Dots (Dot-1 Builder / Dot-2 Reviewer)<br/>HTTPS Tunnel → Local Collab-Dot MCP Bridge"]
    end

    WebNext <--> Preload
    WebLegacy <--> Preload
    Cards <--> Main
    Preload <-->|"Electron IPC"| Main
    Main <--> Client
    Client <-->|"stdio · NDJSON JSON-RPC 2.0"| RPC

    RPC --> Kernel
    RPC --> ACP
    RPC --> SuperAgent
    RPC --> Collab
    RPC --> Memory2
    RPC --> Items
    RPC --> Spark
    RPC --> Voice
    RPC --> Remote
    RPC --> Tools

    Collab <==|"AES-256-GCM Ciphertext"|==> Relay
    Remote <==|"E2EE Mobile Tunnel"|==> Relay
    Collab <-->|"HMAC-SHA256 + Bearer MCP"| Dots
```

---

## 3. Process & Wire Protocol Flow

All runtime traffic between Electron main and `flint-daemon --stdio` uses **newline-delimited JSON-RPC 2.0 (NDJSON)** over standard input and output:

- **Request / Response:** Electron main writes a single JSON line containing `{ jsonrpc: "2.0", id, method, params }` to daemon `stdin`. The daemon executes the registered handler in `src/crates/flint/daemon-rpc/src/lib.rs` and replies on `stdout` with a matching `id`.
- **Streaming Events:** Long-running agent turns, terminal PTY chunks, voice download progress, and Super-Agent status transitions are emitted as unsolicited `host/event` notifications (no `id`) via `DaemonEventBus`, forwarded by Electron main to subscribed windows through the preload bridge.
- **Startup Zero-Flash Bootstrap:** Before React mounts, Electron `startupBootstrap.ts` and `preload.ts` inject initial appearance attributes, locale, and surface tokens so light and dark themes paint without flash.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Renderer (web-ui-next / web-ui)
    participant Preload as Preload Bridge
    participant Main as Electron Main
    participant Daemon as flint-daemon (Rust)
    participant Engine as Kernel or ACP Agent

    UI->>Preload: invoke("session_send_turn", params)
    Preload->>Main: ipcRenderer.invoke(channel, payload)
    Main->>Daemon: stdin: {"jsonrpc":"2.0","id":42,"method":"...","params":{...}}
    Daemon->>Engine: Dispatch turn (Native Kernel loop or ACP session)
    Engine-->>Daemon: Streaming tokens, tool calls, permission requests
    Daemon-->>Main: stdout: {"jsonrpc":"2.0","method":"host/event","params":{...}}
    Main-->>Preload: webContents.send("flint:host-event", event)
    Preload-->>UI: Reactive store update (batched stream buffer)
    Engine-->>Daemon: Turn completed
    Daemon-->>Main: stdout: {"jsonrpc":"2.0","id":42,"result":{...}}
    Main-->>Preload: Resolve IPC promise
    Preload-->>UI: Turn completion state
```

---

## 4. Dual Frontend Tracks & Prism Flagship Themes

Electron supports two completely decoupled renderer tracks served over the exact same `window.__FLINT_DESKTOP_HOST__` contract and `flint-daemon` backend:

1. **Resolution precedence** (`src/apps/electron/src/windows.ts`):
   1. Explicit CLI flags: `--ui-next` or `--ui-legacy`
   2. Environment variable: `FLINT_UI_NEXT=1` / `FLINT_UI_NEXT=0`
   3. Saved user preference: `config/ui-track.json`
   4. Default fallback: `src/web-ui`

2. **Production Workbench (`src/web-ui`) & Four Prism Flagship Themes**:
   - Built on a unified semantic token architecture audited by `scripts/audit-appearance-contracts.mjs` and `scripts/validate-theme-visual-contract.mjs`, supporting dual-state optical surfaces (`reducedBlur` crisp solid default with optional frosted optical glass).
   - Ships four flagship Prism palettes defined in `src/web-ui/src/infrastructure/appearance/builtins/prismPalettes.ts` (and registered in `src/web-ui/src/infrastructure/appearance/builtins/palettes.ts`):
     - **`flint-prism-obsidian`** (Dark) — cool graphite obsidian with five-tier optical elevation and ice-cobalt accents.
     - **`flint-prism-warm`** (Dark) — deep espresso charcoal tuned for low-blue-light reading with terracotta-amber highlights.
     - **`flint-prism-crystal`** (Light) — crisp alpine daylight canvas with glacier-mist sidebar and sapphire accents.
     - **`flint-prism-alabaster`** (Light) — archival gallery plaster paper with linen sidebar and kiln-terracotta accents.

3. **`src/web-ui-next` Architecture (`@flint/web-ui-next`)**:
   - **Modern Chromium-only stack:** React 19, Vite 7, TypeScript 5.8 (`strict`), Tailwind CSS v4 (`@tailwindcss/vite`), Base UI (`@base-ui/react`), Zustand v5, `motion`, `i18next`, `@tanstack/react-virtual`.
   - **Zero legacy coupling:** Zero `@tauri-apps/*` dependencies, zero `.scss` files, and no design-system prebuild bottleneck.
   - **20-Role `flint.skin` v1 Theme Engine:** Maps semantic skin roles (`canvas`, `sidebar`, `surface`, `surfaceElevated`, `text`, `textMuted`, `border`, `accent`, code/terminal colors, and status tones) onto `--flint-*` CSS custom properties consumed by Tailwind v4, supporting both airy layered Light themes and focused Dark themes alongside custom JSON skin imports.
   - **Lazy-Loaded Heavy Capabilities:** Heavy workbench tools (`monaco-editor`, `@xterm/xterm`, `mermaid`, `pdfjs-dist`, `echarts`, `katex`) are isolated into on-demand chunks so cold startup remains fast.
   - **Focused Scene Organization:** `src/web-ui-next/src/scenes/` separates `chat`, `assistants`, `super-agent`, `memory`, `sparks`, `editor`, `git`, `terminal`, `search`, `remote-workspaces`, `desktop-surfaces`, `document-tools`, `visual-tools`, and `settings`.

4. **Legacy Tauri Host Coexistence:** The existing Tauri host (`src/apps/desktop`) continues to pair with `src/web-ui` during transition, while `web-ui-next` is exclusively built for Electron + `flint-daemon`.

---

## 5. Multi-Engine Execution Layer

Flint separates the workbench experience from whichever AI runtime executes a turn:

| Track | Implementation | Capabilities |
|---|---|---|
| **Native Rust Engine** | `flint-kernel` + `flint-harness` + `flint-freehand` | Owns the model/tool execution loop, persistent session tree, steering queue, context compaction, cancellation, and preset-based tool mounting (`standard`, `freehand`, `code`, `verify`, `research`, `creator`). Host capabilities are injected through explicit ports. |
| **External ACP Bridge** | `openbitfun-acp` + `daemon-rpc/src/acp_bridge.rs` | Connects external agents over the **Agent Client Protocol (ACP)**—including **Antigravity (`agy acp`), Codex, Claude Code, OMP, OpenCode, Cursor**, and custom ACP servers—with unified session projection journals, permission prompts, model overrides, reasoning effort, and service-tier controls. |

---

## 6. Super-Agent L2 / L1 / L0 Orchestration

`flint-super-agent` and `flint-mcp-orchestration` coordinate multi-agent software engineering through an explicit three-tier hierarchy with strict topology guardrails:

```mermaid
flowchart TD
    User["User"] <--> Chief["L2 Chief-of-Staff<br/>Global Overview · Proactive Patrol<br/>Unified Approval Gate · Serial Merge Queue"]

    Chief -->|"Dispatch / Workflow Blueprint"| L1A["L1 Assistant A<br/>Persistent Persona (SOUL.md / IDENTITY.md)<br/>Isolated Assistant Memory"]
    Chief -->|"Dispatch / Workflow Blueprint"| L1B["L1 Assistant B<br/>Persistent Persona &amp; Domain Context"]

    L1A -->|"Stateless Delegation"| L0R["L0 Worker: researcher<br/>Read-only Audit (No Worktree)"]
    L1A -->|"Isolated Git Worktree"| L0C["L0 Worker: coder / frontend<br/>Scoped Allowed/Forbidden Paths"]
    L1B -->|"Isolated Git Worktree"| L0V["L0 Worker: verifier<br/>Independent Test &amp; Regression Run"]

    L0C -->|"Structured Handoff"| Queue["Unified Approval &amp; Serial Merge Queue"]
    L0V -->|"Verification Result"| Queue
    Queue -->|"Track 1 Rollup &amp; DAG Unlock"| Chief
```

- **Topology Rules (`src/crates/flint/super-agent/src/types.rs`):**
  - **L2 Chief** oversees cross-assistant plans, proactive conflict/stall patrols, unified approvals, and serial merges.
  - **L1 Assistants** own domain missions, maintain isolated memory and persona files, and may dispatch L0 workers—direct L1→L1 delegation is prohibited by topology so cross-domain coordination remains observable at L2.
  - **L0 Workers** are stateless leaves (no grandchild spawning). Write-capable templates (`coder`, `frontend`, `verifier`) execute inside isolated Git worktrees with path constraints and report structured handoffs (`filesChanged`, `diffStats`, `pitfalls`).
- **Durable Tracking:** `flint-items` maintains an append-only work ledger with optimistic concurrency versioning (`expectedVersion`) and `doneMeans` acceptance criteria.

---

## 7. Collab Room & Native Dual Dot MCP 2.0 Bridge

`flint-collab-protocol`, `flint-collab-room`, and `flint-relay-server` (`/v2/room`) enable cross-user, multi-host human + AI collaboration without a central plaintext database:

```mermaid
flowchart LR
    subgraph HostA["Host A (flint-daemon)"]
        RoomA["CollabRoomEngine<br/>SQLite E2EE Journal"]
        GuardA["PolicyGuard &amp; MemoryFirewall<br/>(MemoryScope::Room Only)"]
        DotBridge["Collab-Dot MCP HTTP Bridge<br/>127.0.0.1:18793 · dot_bridge.sqlite3"]
        RoomA <--> GuardA
        RoomA <--> DotBridge
    end

    Relay["flint-relay-server (/v2/room)<br/>Stateless Zero-DB Blind Relay<br/>Bounded Ciphertext Ring Buffer"]

    subgraph HostB["Host B (flint-daemon)"]
        RoomB["CollabRoomEngine<br/>SQLite E2EE Journal"]
        GuardB["PolicyGuard &amp; MemoryFirewall"]
        RoomB <--> GuardB
    end

    Dots["Cloud ChatGPT Dots<br/>Dot-1 (Builder) · Dot-2 (Reviewer)"]

    RoomA <==|"Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM"|==> Relay
    Relay <==|"AES-256-GCM Ciphertext Frames"|==> RoomB
    DotBridge <-->|"HTTPS Tunnel · Bearer MCP + HMAC-SHA256 Webhook"| Dots
```

- **Zero-Knowledge Blind Relay:** `flint-relay-server` fans out ciphertext frames with an in-memory bounded ring buffer and owner-signed `auth_tag` rotation; room plaintext and source code never leave participating hosts unencrypted.
- **Hard Memory Firewall:** Room-mounted assistants run under `MemoryAccessPolicy::RoomIsolated` (`MemoryScope::Room`), preventing room prompts from reading or mutating `global` or personal `assistant` memory.
- **Native Dual Dot Bridge:** Built-in local MCP HTTP bridge exposes `events/list`, `events/subscribe`, `events/unsubscribe`, `collab_read_thread`, `collab_report_progress`, `collab_post_reply`, and `collab_yield_human`. All Dot credentials (`bearer_token`, `signing_secret`, `callback_url`) stay isolated in local `.flint/collab/dot_bridge.sqlite3` and never enter room E2EE events. Ping-pong relay loops between Dots are protected by per-thread hop breakers (`max_hops`, default 6). See [Collab Room RFC](collab-room.md) and [Dual Dot Setup Guide](../guides/collab-room-dot-setup.md).

---

## 8. Memory 2.0 Architecture

`flint-memory2` provides durable, transparent, local-first memory across isolated scopes:

```mermaid
flowchart LR
    subgraph Scopes["Scoped Visibility (Markdown Source of Truth)"]
        G["global<br/>&lt;product_home&gt;/memory/"]
        P["project<br/>&lt;workspace&gt;/&lt;hidden_dir&gt;/memory/"]
        A["assistant<br/>Assistant Workspace (SOUL.md sibling)"]
        S["session<br/>&lt;product_home&gt;/memory/sessions/&lt;id&gt;/"]
        R["room (RoomIsolated)<br/>.flint/collab/rooms/&lt;room_id&gt;/memory/"]
    end

    Scopes -->|"Atomic Whole-File Writes<br/>Soft supersededBy History"| Engine["MemoryEngine<br/>(flint-memory2)"]
    Engine -->|"Derived &amp; Rebuildable"| FTS["SQLite FTS5 Index<br/>(Default Keyword Search)"]
    Engine -.->|"Opt-In Switch (Off by Default)"| Vec["Hybrid RRF Vector Search<br/>(API Key in Encrypted Vault)"]
    Engine <--> MCP["MCP Tools<br/>memory_search · memory_remember · memory_forget"]
```

- **Crash-Safe Markdown Truth:** Every fact is stored in self-describing Markdown via atomic whole-file replacement. Updating a fact appends the replacement and marks the prior entry `supersededBy`, preserving auditability and rollback.
- **Privacy by Default:** Local SQLite FTS5 keyword search works completely offline. Cloud embeddings are optional and disabled by default; when enabled, credentials stay in the OS-backed encrypted credential vault and are never written to plain JSON settings.
- **Distillation Tracks:** Completed L0 handoffs roll up into L1 isolated memory and L2 Chief timeline (Track 1), while 1-on-1 assistant sessions distill durable signals during cooldown (Track 2).

---

## 9. Extended Desktop & Remote Subsystems

| Subsystem | Key Modules | Architectural Responsibility |
|---|---|---|
| **Spark Runtime (Mini-Apps)** | `src/crates/flint/spark-runtime/`, `src/crates/flint/daemon-rpc/src/spark_runtime_bridge.rs` | Renders interactive local Sparks inside untrusted surfaces with manifest validation, strict Content Security Policy (CSP), and explicit permission checks (`host_dispatch.rs`, `permission_policy.rs`) before touching FS, shell, or network. |
| **Passive Desktop Cards & Tray** | `src/apps/electron/src/passiveDesktopCard.ts`, `tray.ts`, `notificationOverlay.ts` | Non-focus-stealing auxiliary floating cards (`showInactive()`), system tray integration, and native notification overlays managed safely by Electron main. |
| **Voice Input Runtime** | `src/crates/flint/daemon-rpc/src/voice_input_runtime.rs` | Zero-Tauri speech-to-text supporting pinned offline `sherpa-onnx` models (SHA-256 verified, resumable HTTP Range download) as well as OpenAI-compatible and Gemini cloud STT endpoints. |
| **Remote Workspaces & SSH** | `src/crates/flint/daemon-rpc/src/ssh_forward.rs`, `src/crates/services/services-integrations/` | OpenSSH `direct-tcpip` (`-W`) managed port forwarding, remote workspace browsing, file editing, and remote terminal execution without leaking local credentials. |
| **Browser & Desktop Automation** | `src/crates/flint/daemon-rpc/src/slipwing_runtime.rs`, `fingerprint_browser_runtime.rs` | Optional managed fingerprint Chromium profiles (CDP) and Slipwing automation bridges under explicit user opt-in. |

---

## 10. Security, Privacy & Verification Boundaries

- **Renderer Isolation:** Every workbench window enforces Chromium sandboxing, `contextIsolation: true`, and `nodeIntegration: false`. Preload exposes only vetted IPC channels.
- **Honest Network Disclosure:** Local-first storage keeps workspace files and memory on disk, but configured model providers, ACP agents, MCP servers, blind relays (ciphertext only), and optional cloud STT/embedding endpoints receive the inputs sent to them.
- **Automated Guardrails in CI:**
  - `scripts/check-repo-hygiene.mjs` — blocks private keys, tokens, and personal absolute paths.
  - `scripts/qa/outbound-allowlist-check.mjs` & `scripts/qa/outbound-hosts-check.mjs` — prevents accidental references to retired upstream endpoints.
  - `scripts/qa/brand-scan.mjs` — enforces zero user-visible legacy brand leaks (`EXIT 0`).
  - `.github/workflows/checks/public_examples.py` — blocks machine aliases, private IPs, and personal home paths in public documentation and CI files.
  - `scripts/check-git-object-sizes.mjs` — rejects oversized (> 5 MiB) Git objects across commit history.
