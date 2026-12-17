# Desktop runtime

The Electron shell can load either renderer track. Switching tracks changes the UI, not the process that runs a native agent turn. Electron main owns the windows and the daemon connection. The Rust daemon dispatches product operations; it is not a renderer subprocess. This guide follows the Electron path, not the separate Tauri host.

```mermaid
flowchart TD
    subgraph Desktop["Desktop host — one renderer per workbench"]
        A["web-ui (default · 4 Prism Flagship Themes)"] <--> P["Isolated preload"]
        B["web-ui-next (--ui-next · flint.skin v1)"] <--> P
        P <-->|"Electron IPC"| M["Electron main"]
    end
    M <-->|"stdio · NDJSON / JSON-RPC 2.0"| D["flint-daemon"]
    subgraph Execution["Who runs the turn?"]
        N["flint-kernel + flint-harness"]
        C["ACP client"] <-->|"ACP"| E["External agent"]
    end
    D --> N
    D --> C
    subgraph Services["Rust services exposed by the daemon"]
        O["Super-Agent<br/>L2 Chief → L1 assistants → L0 workers"]
        K["Collab Room &amp; Dual Dot Bridge<br/>E2EE journal · MemoryFirewall · MCP 2.0 HTTP"]
        R["Memory 2.0<br/>Markdown records + SQLite search index"]
        S["Spark runtime<br/>manifest, workers and grants"]
    end
    D --> O
    D --> K
    D --> R
    D --> S
```

## Trace a desktop operation

1. **Window → preload.** In [windows.ts](../../src/apps/electron/src/windows.ts), `resolveUiTrack` selects the [legacy UI](../../src/web-ui/src/) or [next UI](../../src/web-ui-next/src/). Explicit `--ui-next` / `--ui-legacy` flags take precedence over `FLINT_UI_NEXT`, then the saved preference; the fallback is `web-ui`. `FlintWindowManager` loads the workbench with context isolation, the Chromium sandbox enabled and Node integration disabled. The [preload](../../src/apps/electron/src/preload.ts) exposes the role-appropriate `__FLINT_DESKTOP_HOST__` API through Electron's context bridge, not a raw daemon handle.
2. **Preload → main.** [`registerIpcHandlers`](../../src/apps/electron/src/main.ts) is the place to distinguish shell operations, such as window management, from invokes that main forwards to Rust. Both UI tracks meet at this boundary.
3. **Main ↔ daemon.** [`FlintDaemonClient`](../../src/apps/electron/src/daemonClient.ts) manages the child-process connection. The [TypeScript protocol](../../src/apps/electron/src/protocol.ts) and [Rust dispatcher](../../src/crates/flint/daemon-rpc/src/lib.rs) use newline-delimited JSON: one JSON-RPC message per line. Main writes a request with an ID and method to stdin. On stdout, a result or error with the same ID completes that request; an unsolicited `host/event` notification has no ID and is forwarded as an event. If a command returns but the UI never updates, trace the notification through main and preload separately from the reply.

## Native turns and external agents

For a native turn, start at the daemon's [Kernel RPC handlers](../../src/crates/flint/daemon-rpc/src/kernel/rpc.rs). The [Kernel](../../src/crates/flint/kernel/src/lib.rs) owns the model/tool loop, session tree, steering queue and cancellation. It asks for host capabilities, such as workspace access and permission decisions, through ports. The [Harness](../../src/crates/flint/harness/src/lib.rs) configures that same engine **in process**: a preset mounts a set of tools and extensions. For example, a missing tool in one preset points to Harness registration; incorrect turn sequencing across presets points to the Kernel.

For an external agent, follow the daemon's [ACP bridge](../../src/crates/flint/daemon-rpc/src/acp_bridge.rs) into the [Agent Client Protocol client](../../src/crates/interfaces/acp/src/client/). The client sends session requests and receives updates; the external agent runs its own loop. ACP is the agent-facing protocol, not another name for the desktop-to-daemon wire. [Freehand](../../src/crates/flint/freehand/src/lib.rs) also exposes the native Kernel/Harness through a thin CLI and ACP adapter. A protocol name alone does not identify which engine executed a turn.

## Delegation and memory

[Super-Agent orchestration](../../src/crates/flint/super-agent/src/orchestrator.rs) allocates responsibility for work. **Chief (L2)** coordinates across assistants. An **L1 assistant** owns an assignment and can delegate scoped tasks to **L0 workers**, which report results back. These are delegation roles, not process tiers or required stages of every turn. The [tier rules](../../src/crates/flint/super-agent/src/types.rs) make workers leaves: they cannot dispatch grandchildren, and L1 assistants coordinate through the Chief rather than delegating to each other. The coordinator tracks missions, handoffs and pending approvals separately from model conversation history.

[Memory 2.0](../../src/crates/flint/memory2/src/lib.rs) stores facts in scoped [Markdown records](../../src/crates/flint/memory2/src/markdown_store.rs). Markdown is the source of truth; the [SQLite index](../../src/crates/flint/memory2/src/sqlite_index.rs) is derived and uses FTS5 for keyword search. Global, project, assistant, session, and room-isolated records have different visibility. If a fact is missing from search, check the record and its scope before investigating the index. Cloud embeddings are optional and off by default; enabling them can send memory text to the configured provider. This model applies to memory, not to all desktop data: the Kernel has a separate [session tree](../../src/crates/flint/kernel/src/session_tree.rs) for conversation history.

## Collab Room & Dual Dot bridge

[Collab Room](../../src/crates/flint/collab-room/src/lib.rs) runs inside `flint-daemon` with a local SQLite E2EE journal and connects to `flint-relay-server` (`/v2/room`) using Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM frames (`flint-collab-protocol`). Mounted room assistants are restricted by `MemoryAccessPolicy::RoomIsolated` (`MemoryScope::Room`) so personal global or assistant memories cannot leak into shared rooms. When cloud ChatGPT Dots are attached via the local **Collab-Dot MCP HTTP bridge** (`127.0.0.1:18793`), all bearer tokens, signing secrets, and webhook callback URLs remain confined to local `.flint/collab/dot_bridge.sqlite3` and are never written to room events. See [Collab Room RFC](collab-room.md) and [Dual Dot Setup Guide](../guides/collab-room-dot-setup.md).

## Spark trust boundary

A Spark document is application content, not trusted desktop chrome. On the Electron side, [window and protocol routing](../../src/apps/electron/src/windows.ts) determines what content is loaded and whether a window gets the desktop preload. On the Rust side, [Spark runtime](../../src/crates/flint/spark-runtime/src/lib.rs) owns the manifest and builds the Spark bridge and content security policy. For a Spark request to use the filesystem, shell or network, inspect [host dispatch](../../src/crates/flint/spark-runtime/src/host_dispatch.rs) and the [permission policy](../../src/crates/flint/spark-runtime/src/permission_policy.rs). Displaying a Spark does not grant it the main renderer's IPC authority.

[Documentation index](../README.md) · [Flint Architecture](FLINT_ARCHITECTURE.md) · [Developer Quickstart](../guides/developer-quickstart.md) · [Contributing](../../CONTRIBUTING.md)
