# Flint documentation

Project overview and setup: [English](../README.md) · [中文](../README.zh-CN.md) · [日本語](../README.ja.md). For changes, start with [Contributing](../CONTRIBUTING.md) and the [repository guide](../AGENTS.md).

## Current desktop

Start with [Desktop runtime](architecture/desktop-runtime.md) for the architecture and [Contributing](../CONTRIBUTING.md) for the two-terminal development loop. The [shell guide](../src/apps/electron/README.md) covers shell-specific regression tools.

- **Which UI runs?** Electron's [renderer selector](../src/apps/electron/src/windows.ts) defaults to `src/web-ui` (the `legacy` track). `--ui-next` or `FLINT_UI_NEXT=1` opts into `src/web-ui-next`. Both tracks use Electron; `legacy` here does not mean Tauri.
- **Where is an operation implemented?** Follow the [preload bridge](../src/apps/electron/src/preload.ts) to [Electron main](../src/apps/electron/src/main.ts). Main handles shell operations; the [daemon client](../src/apps/electron/src/daemonClient.ts) sends Rust calls to `flint-daemon` as newline-delimited JSON-RPC over stdio. Start at the [daemon command registrations](../src/crates/flint/daemon-rpc/src/lib.rs) to find a handler.
- **Which commands target Electron?** Use the [shell package scripts](../src/apps/electron/package.json). The root `desktop:dev` and `desktop:build` scripts still invoke the [Tauri dev runner](../scripts/dev.cjs) and [Tauri builder](../scripts/desktop-tauri-build.mjs), respectively.

## Domain references

| Question | Where to look |
| --- | --- |
| Which layer owns a change? | [Product architecture](architecture/product-architecture.md) explains the OpenBitFun 4+1 design; [Rust dependency boundaries](architecture/rust-build-dependency-boundaries.md) explains the crate rules. Use the [workspace manifest](../Cargo.toml) for actual members. For example, the [Flint product definition](../products/flint/product.jsonc) names a CLI, but `src/apps/cli` is not a workspace member. |
| How are session views restored? | [Session projection](architecture/session-projection.md) explains ordered replay and read fences; [FlowChat](../src/web-ui/src/flow_chat/) is the default renderer's implementation. |
| Where does a remote operation run? | [Workspace transport](architecture/remote-workspace-transport.md) describes who owns the files and processes. The [remote surface contract](architecture/remote-surface-contract.md) explains routing policy, not which operations the Electron host implements. |
| Where do translations belong? | [I18n architecture](architecture/i18n.md) and the [development guide](development/i18n.md) describe resource ownership; the [locale contract](../src/shared/i18n/contract/locales.json) defines IDs and fallbacks. |

## Roadmaps, inventories and release history

- The [Flint blueprint](flint-architecture-blueprint.md) records the original milestones and later notes on Items and Super-Agent dispatch. The [Electron migration](plans/electron-shell-migration-plan.md), [kernel and harness](plans/flint-kernel-architecture-design.md) and [next renderer](plans/web-ui-next-architecture.md) plans explain design decisions; their counts, checklists and cutover criteria are not current delivery status.
- The [OpenBitFun features and settings catalog](interactive-capabilities/README.md) is generated. Its [generator](../scripts/generate-interactive-capabilities.mjs) uses Tauri registrations and source markers. A catalog entry is not evidence of an Electron or daemon handler.
- The [performance reports](performance/) record particular revisions and workloads. The [release guide](development/releasing.md) and [download verification examples](verify-downloads.md) concern OpenBitFun releases. Flint has a separate [Electron packaging configuration](../src/apps/electron/electron-builder.yml); a build recipe does not establish that a signed package was published.
