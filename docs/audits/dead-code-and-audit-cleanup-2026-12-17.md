# Dead Code, Audit Red-Lights & Heavy Dependency Cleanup Report (2026-12-17)

> Scope: Lane 15 read-only codebase audit + `scripts/motion-audit-baseline.json` ratchet tightening, followed by **Lane 15B unlocked cleanup patch** (orphan appearance descriptor removal, verified dead code deletion, and `@xterm/xterm` static value-import leak fix).
> Hard constraints respected: no local `tsc`/`vite`/`vitest`/`eslint`/`cargo`/`pnpm install`, zero edits outside allowed paths, zero changes to `scripts/audit-appearance-contracts.mjs` rules, and zero touches to any parallel-lane forbidden paths.

---

## 1. Executive Summary

| Audit / Track | Command | Status / Result | Notes |
|---|---|---|---|
| Motion Audit Ratchet | `node scripts/audit-web-motion.mjs --check` | **EXIT 0 (PASS)** | `cubicBezierNonWhitelistedMax` tightened **`150 → 136`** (`-14`); `layoutPropAnimationLocations`: `43/43`, `unresolvedKeyframesLocations`: `5/5`, `flint token dead fallbacks`: `0/0`. |
| Appearance DOM Contract Unit Tests | `node --test scripts/appearance-dom-contracts.test.mjs` | **EXIT 0 (7/7 PASS)** | All 7 AST contract tests pass. |
| Appearance Contract Audit | `node scripts/audit-appearance-contracts.mjs` | **EXIT 1: `151 → 101` failures (`-50`), `73 → 69` files (`-4`)** | Lane 15B unloaded 4 orphaned descriptors (`-50` red lights in one pass); remaining 101 failures belong to active parallel-lane files — see §2 & §6. |
| Dead Code & Orphan Module Audit | Read-only import-graph scan (`src/web-ui/src`, 4,414 files) + Lane 15B cleanup | **2,875 reachable / 7 dead files deleted in 15B** | Segmented into **Tier A (pure dead — deleted)**, **Tier B (registry/ratchet/config coupled — 4 orphan descriptors deleted, `OverviewSplitCard` reclassified & deleted with `catalog` part)**, **Retained-for-Test (`FloatingMiniChat.scss`)**, and **Tier C (test-only retained helpers)** — see §3 & §6. |
| Dependency & Lazy-Loading Audit | Read-only scan of `src/web-ui/package.json` & `package.json` + Lane 15B fix | **`@xterm/xterm` static value-import leak FIXED** (`TerminalActionManager.ts:7` → `import type`) | 0 completely unreferenced runtime deps; 3 production-zero deps (`jszip`, `decode-named-character-reference`, `immer` via `zustand/middleware/immer`) — see §4 & §6. |

---

## 2. `appearance:contract-audit` Status & Blockers (Why It Cannot Be Cleared Within Lane 15's Fence)

Running `node scripts/audit-appearance-contracts.mjs` reports **151 failures across 73 files** (not just 2):

| Failure Category | Count |
|---|---:|
| Registered part/state has no exact DOM contract / state source | 62 |
| Styled production component / compound owner missing Appearance contract | 41 |
| Unknown Appearance part / state / facet / component id | 35 |
| Legacy CSS token prefix / legacy Theme DOM contract | 7 |
| Appearance surface & part must be declared together on the same DOM node | 4 |
| Top-level Scene missing colocated `appearance.ts` (`CollabRoomScene.tsx`, `SuperAgentScene.tsx`) | 2 |
| **Total** | **151** |

### Root Cause of the 2 Historically Flagged Surfaces (`market-account-controls` & `peer-device`)

Both descriptors are **100% orphaned remnants** whose UI components were already deleted in earlier slimming commits (e.g. `d77762a` removed miniapp market; peer-device dialog UI was removed leaving only transport/catalog TS services):

1. **`src/web-ui/src/features/market-account/appearance.ts`** — **11 audit failures** (7 parts: `root`, `identityTrigger`, `profile`, `login`, `waiting`, `error`, `actions`; 4 states: `loading`, `signedOut`, `signedIn`, `authorizing`):
   - `src/web-ui/src/features/market-account/` contains **only** `appearance.ts` (zero TSX components).
   - `grep "market-account-controls" src/web-ui/src` hits **only** `appearance.ts:4`.
   - Still imported and registered in **`src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts`** (lines `76` and `386`).
2. **`src/web-ui/src/infrastructure/peer-device/appearance.ts`** — **33 audit failures** (25 parts + 8 states including `peer-device.error`):
   - `src/web-ui/src/infrastructure/peer-device/` contains only pure `.ts` service/transport modules (zero `.tsx` UI components declaring `data-openbitfun-component="peer-device"`).
   - Still imported and registered in **`src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts`** (lines `62` and `336`).
3. **Additional orphaned descriptors in the same boat**:
   - `src/web-ui/src/infrastructure/config/components/ModelBilling.appearance.ts` (3 failures: `root`, `editor`, `compactSummary`) — `ModelBilling.tsx` no longer exists; only `ModelBilling.appearance.ts` and `ModelBilling.scss` remain.
   - `src/web-ui/src/app/scenes/shell/appearance.ts` (3 failures: `shell.root`, `shell.loading`, `shell.active`) — no DOM renders `data-openbitfun-scene="shell"`.

### Why Lane 15 Did Not Mutate These Files

- Lane 15's write permissions are strictly fenced to:
  - Allowed: `scripts/motion-audit-baseline.json`, `docs/audits/dead-code-and-audit-cleanup-2026-12-17.md`
  - Forbidden (precedence): `src/web-ui/src/infrastructure/appearance/` (which owns `defaultAppearanceRegistry.ts`), `NavPanel/`, `sparks/`, `skills/`, `super-agent/`, `SceneViewport.tsx`, etc.
- Deleting `market-account/appearance.ts` or `peer-device/appearance.ts` without simultaneously removing their `.registerComponent(...)` imports from `src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts` (forbidden) would immediately break TypeScript compilation and Vite bundling.
- Furthermore, ~107 of the 151 failures belong to active parallel-lane files (`NavPanel/`, `sparks/`, `super-agent/`, `collab-room/`, `prism-suite/`, `SceneViewport.tsx`, `PersonalOverviewScene.tsx`, etc.).

### Chief Follow-Up Action Plan for `appearance:contract-audit`

1. **Immediate `-50` failures (orphan descriptor cleanup)** once `infrastructure/appearance/` is unlocked:
   - Remove imports & `.registerComponent(...)` calls for `marketAccountControlsAppearanceDescriptor`, `peerDeviceAppearanceDescriptor`, `modelBillingAppearanceDescriptor`, and `shellAppearanceDescriptor` from `src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts`.
   - Delete:
     - `src/web-ui/src/features/market-account/appearance.ts` (entire directory becomes empty)
     - `src/web-ui/src/infrastructure/peer-device/appearance.ts`
     - `src/web-ui/src/infrastructure/config/components/ModelBilling.appearance.ts` & `ModelBilling.scss`
     - `src/web-ui/src/app/scenes/shell/appearance.ts`
2. **Remaining 101 failures**: Assign per-lane owners (`sparks/`, `prism-suite/`, `collab-room/`, `super-agent/`, `NavPanel/`, `flow_chat/`, `profile/`, `settings/`) to add missing DOM attributes / colocated `appearance.ts` files and remove the 7 legacy CSS token / theme DOM references (`RemoteDevicesSettingsPage.tsx`, `SidebarSparkWidget.{tsx,scss}`, `SparkIsland.{tsx,scss}`, `SparkTilePanel.scss`, `PrismContextVial.scss`).

---

## 3. High-Confidence Dead Code & Orphan File Audit (`src/web-ui/src`)

Method: Full import/export/dynamic-`import()`/`@use`/`@import`/`new URL()`/`import.meta.glob` reachability graph across all **4,414** files under `src/web-ui/src` seeded from production entrypoints (`main.tsx`, `index.html`, `design-system-theme.css`, `tailwind.css`, `WindowControls.scss`, `font-profiles/*`, i18n & visualize `import.meta.glob` roots), cross-checked against full-repo text search (`src/`, `scripts/`, `tests/`, `design-system/`, `packages/`).

- Reachable from production entrypoints: **2,875** files
- Unreachable non-test code/style files: **67** files

### Tier A — 100% Verified Pure Dead Files (Zero External Code/Test/Config/Contract References)

Zero coupling to registries, ratchets, or appearance descriptors:

| File | Lines | Size | Status (Lane 15B) | Evidence |
|---|---:|---:|---|---|
| `src/web-ui/src/infrastructure/config/components/ModelBilling.scss` | 64 | 2,975 B | **Deleted in 15B** | 0 imports repo-wide (`ModelBilling.tsx` already removed). |

### Tier B — Dead Production Modules Coupled to Registry / Descriptor / Ratchet / Config Entries

Deleting these requires coordinated 1-line updates in `defaultAppearanceRegistry.ts`, colocated `appearance.ts`, `layer-stacking.ratchet.json`, or `tsconfig.json`:

| Dead File Group | Lines | Blocking / Coupled Reference(s) | Status (Lane 15B) | Cleanup Value |
|---|---:|---|---|---|
| `src/web-ui/src/app/scenes/personal-overview/OverviewSplitCard.{tsx,scss}` *(reclassified from Tier A)* | 128 | `src/web-ui/src/app/scenes/personal-overview/appearance.ts` (`{ id: 'catalog' }` part was only rendered by `OverviewSplitCard.tsx:31`) | **Deleted in 15B** (with synchronized removal of `catalog` part) | Removes 128 dead lines with zero new `appearance:contract-audit` failures |
| `src/web-ui/src/features/market-account/appearance.ts` | 21 | `defaultAppearanceRegistry.ts:76,386` | **Deleted in 15B** (directory removed) | **Cleared 11 `appearance:contract-audit` failures** |
| `src/web-ui/src/infrastructure/peer-device/appearance.ts` | 44 | `defaultAppearanceRegistry.ts:62,336` | **Deleted in 15B** | **Cleared 33 `appearance:contract-audit` failures** |
| `src/web-ui/src/infrastructure/config/components/ModelBilling.appearance.ts` | 7 | `defaultAppearanceRegistry.ts:172,452` | **Deleted in 15B** | **Cleared 3 `appearance:contract-audit` failures** |
| `src/web-ui/src/app/scenes/shell/appearance.ts` | 4 | `defaultAppearanceRegistry.ts:81,513` | **Deleted in 15B** | **Cleared 3 `appearance:contract-audit` failures** |
| `src/web-ui/src/app/components/panels/DiffFullscreenViewer.css` | 251 | `src/web-ui/src/shared/ui/layer-stacking.ratchet.json` (1 entry) | Deferred (outside 15B whitelist) | Removes 4 non-whitelisted `cubic-bezier` hits (`136 → 132`) |
| `src/web-ui/src/flow_chat/components/CopyOutputButton.{tsx,css}` + `.appearance.ts` | 208+ | `defaultAppearanceRegistry.ts` only (0 prod/test imports) | Deferred | Shrinks static registry & DOM contract surface |
| `src/web-ui/src/flow_chat/components/TokenUsageIndicator.{tsx,scss}` + `.appearance.ts` | 211+ | `defaultAppearanceRegistry.ts` only (0 prod/test imports) | Deferred | Shrinks static registry & DOM contract surface |
| `src/web-ui/src/flow_chat/components/ImageAnalysisCard.{tsx,scss}` + `.appearance.ts` | 391+ | `defaultAppearanceRegistry.ts` + `src/web-ui/tsconfig.json` | Deferred | Shrinks static registry |
| `src/web-ui/src/infrastructure/config/components/MCPResourceBrowser.{tsx,scss}` + `.appearance.ts` | 454+ | `defaultAppearanceRegistry.ts` only (0 prod/test imports) | Deferred | Shrinks static registry |
| `src/web-ui/src/app/scenes/git/GitNav.{tsx,scss}` + `.appearance.ts` | 282+ | `defaultAppearanceRegistry.ts` + string comments in `GitScene.tsx`/`gitSceneStore.ts` (0 actual imports) | Deferred | Shrinks static registry |

#### Classification Corrections (Lane 15B Audit Review)

- **`OverviewSplitCard.tsx` / `OverviewSplitCard.scss`**: Previously listed under Tier A ("pure dead"). Reclassified to **Tier B (descriptor-coupled dead code)** because `OverviewSplitCard.tsx:31` was the sole DOM producer of `data-openbitfun-scene="personal-overview" data-openbitfun-part="catalog"`. Deleting the component without simultaneously removing `{ id: 'catalog' }` from `src/web-ui/src/app/scenes/personal-overview/appearance.ts` would have introduced a new `appearance:contract-audit` failure. Both the component/style files and the `catalog` part have now been removed together in 15B.
- **`src/web-ui/src/app/layout/FloatingMiniChat.scss`**: Previously listed under Tier B as "100% dead production module". Reclassified to **Active Contract Owner — DO NOT DELETE**. Although not imported by `src/web-ui/src/main.tsx`, it is directly compiled via `sass.compile(...)` by `scripts/generate-miniapp-chat-styles.test.mjs:25` as the canonical stylesheet owner for `src/apps/miniapp-shell/src/generated/chat-styles.css` (`.openbitfun-fmc*` selectors). Retained untouched in 15B.

### Tier C — Unreachable from `main.tsx` but Currently Referenced by Unit/Contract/E2E Tests (Review Before Deletion)

Do **not** blind-delete; confirm with module owners whether feature is retired and delete together with its tests:

- `src/web-ui/src/infrastructure/config/components/McpToolsConfig.{tsx,scss}` (**1,798 lines** — largest dead prod component; only referenced by `McpToolsConfig.test.tsx`, `McpToolsConfig.presentation.test.ts`, and `defaultAppearanceRegistry.ts`)
- `src/web-ui/src/tools/editor/services/EditorManager.ts` (**477 lines** — only imported by `EditorManager.test.ts`)
- `src/web-ui/src/flow_chat/components/modern/SessionFileModificationsBar.{tsx,scss}` (**426 lines** — only imported by its unit test + `CodeChangeColorIntegration.test.ts` + `defaultAppearanceRegistry.ts`)
- `src/web-ui/src/shared/contracts/workspaceLayerContract.ts` (**334 lines** — only imported by `workspaceLayerContract.test.ts`)
- `src/web-ui/src/flow_chat/components/modern/scrollProtocol.ts` (**303 lines** — only imported by `scrollProtocol.test.ts`)
- `src/web-ui/src/flow_chat/components/composer/commandBarInstanceStore.ts` (**267 lines**) & `flow_chat/store/modelOverrideState.ts` (**125 lines**) — only imported by `commandBarInstanceStore.test.ts`
- `src/web-ui/src/app/scenes/profile/views/AssistantQuickInput.{tsx,scss}` (160 lines), `app/scenes/sparks/components/MiniAppCard.{tsx,scss}` (167 lines), `flow_chat/components/ChatEmptyState.{tsx,scss}` (112 lines), `app/components/SplashScreen/SplashScreen.{tsx,scss}` (78 lines), `app/components/NavPanel/components/{BackgroundWorkerBar,MiniAppEntry,WorkspaceSessionGroupingToggle}` (forbidden `NavPanel/` dir)
- `src/web-ui/src/flow_chat/components/codePreviewPerfHarness.tsx` — **Keep** (referenced by `tests/e2e/specs/l1-code-preview-performance.spec.ts`)
- `src/web-ui/src/infrastructure/markdown/MarkdownMathRenderer.preload.ts` & `tools/terminal/components/TerminalOutputRenderer.preload.ts` — referenced only by `startupPerformanceContract.test.ts` (7 lines each; verify if preload hooks were superseded).

---

## 4. `package.json` Zombie Dependencies & Heavy Non-Lazy Dependency Audit

### 4.1 Zero-Production-Import Dependencies in `src/web-ui/package.json`

| Package | Declared In | Production Runtime Usage | Test / Config Usage | Recommendation |
|---|---|---|---|---|
| `jszip` (`^3.10.1`) | `dependencies` | **0 production imports** (production archive code uses `@zip.js/zip.js`) | 5 test files only (`AppearancePackageParser.test.ts`, `visual-skin/{archive,parser,runtime.regression,video-backdrop}.test.ts`) | **Move to `devDependencies`** (or migrate those 5 test fixtures to `@zip.js/zip.js` and remove `jszip` from `src/web-ui/package.json` entirely; note root `package.json` still uses `jszip` for `ppt-live`). |
| `@openuidev/lang-core` (`1.0.2`) | `dependencies` | **0 runtime imports** (2 `import type` only: `genUIOpenUI.tsx:4`, `genUIRenderDiagnostics.ts:1`) | 2 test files (`openui/functions/__tests__/{patterns.test.ts,run.ts}`) | **Move to `devDependencies`** (if `@openuidev/react-lang` already depends on it at runtime; verify lockfile resolution before moving). |
| `immer` (`^11.1.3`) | `dependencies` | **Indirect peer dep** of `zustand/middleware/immer` (used in `src/web-ui/src/app/components/panels/content-canvas/stores/canvasStore.ts:7`) + manual chunk in `vite.config.ts:270` | 0 direct `from 'immer'` imports | **Keep** (required by `zustand/middleware/immer` in `canvasStore.ts`). |
| `decode-named-character-reference` (`1.3.0`) | `dependencies` | **0 direct imports** | Pinned & aliased in `src/web-ui/vite.config.ts:358-359` + tested in `markdownParse.worker.test.ts` (Web Worker browser-condition resolution workaround) | **Keep** (intentional Vite alias workaround). |
| `postcss` (`^8.5.6`) | `dependencies` | 1 runtime import: `src/web-ui/src/infrastructure/appearance/flint/skinCss.ts:1` (`parse`) | 2 contract tests (`sidebarCollapseRecovery.moat.test.ts`, `WorkspaceBody.navigation.test.tsx`) | **Keep** (actively used to AST-sanitize user skin CSS), but confirm `skinCss.ts` is lazy-loaded only when applying custom skins. |
| `colorjs.io` (`^0.7.1`) | `dependencies` | 2 runtime imports: `infrastructure/appearance/flint/flintSkin.ts:1`, `infrastructure/markdown/inlineVisualDocument.ts:1` | 4 contrast tests | **Keep**, review lazy-load boundary if `flintSkin.ts` enters startup path. |

### 4.2 Heavy Non-Lazy Static Import Findings (Bundle Slimming Opportunities)

Verified via `node scripts/report-web-main-static-graph.cjs` (startup entry `main.tsx` has **0 heavy externals** — 412 local modules, clean!) plus static-only BFS from secondary route/scene entrypoints:

1. **HIGH IMPACT — `@xterm/xterm` (~755 kB) leaked statically into `SessionScene` & `ModernFlowChatContainer`!**
   - **Import chain**:
     `SessionScene.tsx` → `ChatPane.tsx` → `ModernFlowChatContainer.tsx` → `VirtualMessageList.tsx` → `VirtualItemRenderer.tsx` → `ModelRoundItem.tsx` → `FlowToolCard.tsx` → `tool-cards/index.ts` → `ExecCommandToolCard.tsx` → `ExecProcessToolCardView.tsx` → `tools/terminal/components/LazyTerminalOutputRenderer.tsx` → `tools/terminal/components/terminalOutputHost.ts` → **`tools/terminal/services/TerminalActionManager.ts:7`**
   - **Exact bug**: `src/web-ui/src/tools/terminal/services/TerminalActionManager.ts:7` writes:
     ```ts
     import { Terminal as XTerm } from '@xterm/xterm';
     ```
     Grep confirms `XTerm` is used **only as a TypeScript type annotation** on lines `15` and `255` (`getTerminal: () => XTerm | null` and `terminal: XTerm | null`), never as a runtime value! Because it is a value import instead of `import type { Terminal as XTerm } from '@xterm/xterm'`, Vite/Rollup treats `@xterm/xterm` as a static dependency of `LazyTerminalOutputRenderer`, defeating its lazy boundary on every chat session open.
   - **1-line fix (APPLIED in Lane 15B)**: Changed `src/web-ui/src/tools/terminal/services/TerminalActionManager.ts:7` from `import { Terminal as XTerm } from '@xterm/xterm';` to `import type { Terminal as XTerm } from '@xterm/xterm';` after verifying `XTerm` is only referenced in type positions (`:15`, `:255`).

2. **MEDIUM IMPACT — `prismjs` imported statically inside `SessionScene` / `ModernFlowChatContainer`**
   - **Chain**: `FlowToolCard.tsx` → `FileOperationToolCard.tsx` → `InlineDiffPreview.tsx` → `flow_chat/components/inlineDiffTokens.ts:1` (`import Prism from 'prismjs'`).
   - Note: Markdown code blocks already lazy-load `react-syntax-highlighter/dist/esm/prism-async-light` via `syntaxHighlighterLoader.ts`, and `highlight.worker.ts` isolates Prism in a Web Worker. Moving `inlineDiffTokens.ts` to lazy/worker tokenization would keep `prismjs` off the initial `SessionScene` chunk.

3. **LOW-MEDIUM IMPACT — `yaml` statically pulled into `WorkspaceBody`, `SessionScene`, `PersonalOverviewScene`, and `ChatInput`**
   - **Chain**: All 4 pull `app/scenes/my-agent/identityDocument.ts` → `yaml`. If only parsed when editing/loading agent identity frontmatter, a lightweight frontmatter parser or dynamic `import('yaml')` avoids bundling `yaml` on the main workspace shell.

4. **Confirmed Properly Lazy-Loaded (No Action Needed)**:
   - `monaco-editor` / `@monaco-editor/react` (only inside `MonacoInitManager.ts`, not in `main.tsx` or `SessionScene` static graph)
   - `pdfjs-dist` (only in `PdfViewer.tsx`) & `pdf-lib` (dynamic `await import('pdf-lib')` in `pdfReview.ts:84`)
   - `echarts` (tree-shaken `echarts/core` in `VisualChart.tsx`, off startup/chat static graph)
   - `mermaid` & `dompurify` (off startup/chat static graph)
   - `katex` & `rehype-katex` (strictly isolated in `MarkdownMathRenderer.tsx`, dynamically imported by `MarkdownRenderer.tsx`)
   - `@tiptap/*` (isolated in `tools/editor/meditor/components/TiptapEditor.tsx`)
   - `@openuidev/react-lang` (isolated in `tools/generative-ui/`)

---

## 5. Verification Evidence

1. **`scripts/motion-audit-baseline.json` tightened**:
   - `cubicBezierNonWhitelistedMax`: `150` → **`136`** (net `-14`, strictly tightened, no field raised)
   - `layoutPropAnimationLocations`: `43` (unchanged)
   - `unresolvedKeyframesLocations`: `5` (unchanged)
   - `node scripts/audit-web-motion.mjs --check` → **EXIT 0 (PASS)**
2. **`node --test scripts/appearance-dom-contracts.test.mjs`** → **EXIT 0 (7/7 PASS)**
3. **`node scripts/audit-appearance-contracts.mjs`** → **EXIT 1 (151 failures; 44 from `market-account-controls` + `peer-device` orphaned descriptors blocked by forbidden path `src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts`, plus 107 parallel-lane failures)**
4. **`git diff --check`** → **EXIT 0**

---

## 6. Lane 15B Execution Patch — Before / After Verification (2026-12-17)

### 6.1 Exact Changes Applied (Whitelist-Only)

1. **Unloaded 4 orphaned appearance descriptors** (`defaultAppearanceRegistry.ts` imports & registrations removed; 4 files deleted, empty `src/web-ui/src/features/market-account/` dir removed):
   - `src/web-ui/src/features/market-account/appearance.ts` (`market-account-controls`, `-11` failures)
   - `src/web-ui/src/infrastructure/peer-device/appearance.ts` (`peer-device`, `-33` failures)
   - `src/web-ui/src/infrastructure/config/components/ModelBilling.appearance.ts` (`model-billing`, `-3` failures)
   - `src/web-ui/src/app/scenes/shell/appearance.ts` (`shell`, `-3` failures)
   - Verified via repo-wide grep that none of these 4 descriptor exports or surface IDs are referenced by `AppearanceRegistry.test.ts` or any other test/source file outside `defaultAppearanceRegistry.ts`.
2. **Deleted verified dead code with synchronized appearance cleanup**:
   - Deleted `src/web-ui/src/infrastructure/config/components/ModelBilling.scss`
   - Deleted `src/web-ui/src/app/scenes/personal-overview/OverviewSplitCard.tsx` and `OverviewSplitCard.scss`
   - Removed `{ id: 'catalog' }` from `src/web-ui/src/app/scenes/personal-overview/appearance.ts`
   - Preserved `src/web-ui/src/app/layout/FloatingMiniChat.scss` (required by `scripts/generate-miniapp-chat-styles.test.mjs`)
3. **Plugged `@xterm/xterm` static value-import leak**:
   - Updated `src/web-ui/src/tools/terminal/services/TerminalActionManager.ts:7` to `import type { Terminal as XTerm } from '@xterm/xterm';`.

### 6.2 Before / After Audit Metrics

| Check | Before (Lane 15) | After (Lane 15B) | Delta |
|---|---|---|---|
| `node scripts/audit-appearance-contracts.mjs` failures | **151** (73 files) | **101** (69 files) | **`-50` failures (`-4` files)** |
| — Registered part/state has no exact DOM contract / state source | 62 | **12** | **`-50`** |
| — Styled production component / compound owner missing Appearance contract | 41 | 41 | `0` |
| — Unknown Appearance part / state / facet / component id | 35 | 35 | `0` |
| — Legacy CSS token prefix / legacy Theme DOM contract | 7 | 7 | `0` |
| — Appearance surface & part must be declared together | 4 | 4 | `0` |
| — Top-level Scene missing colocated `appearance.ts` | 2 | 2 | `0` |
| `node --test scripts/appearance-dom-contracts.test.mjs` | EXIT 0 (7/7 PASS) | **EXIT 0 (7/7 PASS)** | Clean |
| `node scripts/audit-web-motion.mjs --check` | EXIT 0 (`136/136`, `43/43`, `5/5`, `0/0`) | **EXIT 0 (`136/136`, `43/43`, `5/5`, `0/0`)** | Clean |
| `git diff --check` | EXIT 0 | **EXIT 0** | Clean |

### 6.3 Remaining 101 `appearance:contract-audit` Failures by Directory (69 Files)

| Directory | Failures |
|---|---:|
| `src/web-ui/src/app/scenes` | 37 |
| `src/web-ui/src/flow_chat/components` | 17 |
| `src/web-ui/src/app/components` | 15 |
| `src/web-ui/src/features/prism-suite` | 8 |
| `src/web-ui/src/flow_chat/tool-cards` | 5 |
| `src/web-ui/src/app/layout` | 4 |
| `src/web-ui/src/infrastructure/markdown` | 4 |
| `src/web-ui/src/infrastructure/config` | 3 |
| `src/web-ui/src/shared/notification-system` | 2 |
| `src/web-ui/src/app/workbench` | 1 |
| `src/web-ui/src/features/antigravity` | 1 |
| `src/web-ui/src/features/collab-room` | 1 |
| `src/web-ui/src/shared/character-engine` | 1 |
| `src/web-ui/src/tools/editor` | 1 |
| `design-system/packages/ui/src/flow-chat` | 1 |
| **Total** | **101** |
