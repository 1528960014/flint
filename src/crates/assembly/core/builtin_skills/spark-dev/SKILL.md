---
name: spark-dev
description: Design, build, repair, and verify high-craft Flint Sparks using InitSpark, FinalizeSpark, and SparkBrowser.
group: creation
---

# Flint Spark Development & Design Guide

A **Spark** is a first-class interactive desktop micro-app owned by Flint — supporting the **Spark 3.0 six-surface protocol**: independent viewports (`stage`, `tile`, `pip`) plus declarative shared host surfaces (`island`, `sidebar_widget`, `command`), as well as inline chat cards (`inline`).

## 1. Pick a Visual Archetype Before Coding

Never default every Spark to a generic "header + toolbar + white card grid" admin layout. Choose the curated archetype in `InitSpark` (`template`) that actually matches the domain (or offer 2–3 clear choices when the user's visual preference is open-ended):

- **`freeform-board`** *(tldraw / Apple Freeform / PureRef)*: Spatial visual boards, image shelves, sticky notes, moodboards, diagrams. Clean stage (`.sk-stage-clean`), centered floating glass island (`.sk-island`), draggable items, corner zoom pill.
- **`studio-library`** *(Allusion / Eagle / Finder)*: Multi-item media/snippet/prompt libraries. Three-pane `.sk-studio` layout (translucent left nav + clean main grid + right detail inspector).
- **`linear-command`** *(Linear / Raycast / shadcn)* — default: Focused utilities, clipboards, checklists, converters, dev tools. Frameless `.sk-command-bar`, keyboard-first navigation, hairline dividers, single primary CTA.
- **`vercel-geist`** *(Vercel Geist / Origin UI)*: Dashboards, quotas, monitors, JSON/CSV tables. Monochrome typographic precision, asymmetric KPI emphasis, tabular numbers (`.sk-num`).
- **`editorial-gallery`** *(Cosmos / Savee / Swiss Grid)*: Inspiration walls, readers, reports. Generous whitespace, borderless natural-aspect `.sk-masonry`, bottom `.sk-floating-dock`.
- *(Legacy aliases still supported: `tool`, `workbench`, `dashboard`, `canvas`, `ai-copilot`.)*

## 2. End-to-End Authoring Workflow

1. **Create or inspect**:
   - **New Spark**: Call `InitSpark` with `name`, `description`, `icon`, `category`, and the best-fit `template`. Read the returned `design_contract`.
   - **Modify existing Spark**: Inspect `meta.json`, permissions, `source/index.html`, `source/style.css`, and `source/ui.js` first; preserve user data and unrelated behavior.
2. **Author inside `source/` only**:
   - Edit `source/index.html`, `source/style.css`, and `source/ui.js` (plus `source/worker.js` only when Node.js work is genuinely needed).
   - Never hand-edit `compiled.html` or bump `version` in `meta.json`.
   - Zero external CDN `<script>` or stylesheet `<link>` tags — Sparks must work offline and inside inline chat cards.
3. **Compile & pass anti-slop static audit**:
   - Call `FinalizeSpark` with `app_id`.
   - Fix every returned warning immediately (unknown tokens, CDN blockers, header chrome overload, hardcoded hex backgrounds, WebView2 blur traps, missing Agent bridge).
4. **Live QA verification with `SparkBrowser`**:
   - Open the Spark with `SparkBrowser`, verify `auto.errors` is empty, exercise core user actions via `act_bridge` or DOM controls, and check both light and dark legibility plus edge truncation where visual inspection is available.

## 3. High-Craft & Anti-Slop Design Laws

1. **Frameless Toolbar Budget (No Box Soup)**:
   - Keep **at most 1 solid primary CTA** in the header/toolbar; all secondary actions should be borderless ghost buttons (`.sk-btn-ghost`) or inside `.sk-island`.
   - Never dump >2 `<select>` dropdowns or low-frequency settings into the top bar — tuck them into a `.sk-popover`.
   - Avoid **Card-ception** (nesting bordered cards inside bordered cards) and **Status-Chip Soup** (sticking badges on every single item).
2. **Zero Content Occlusion**:
   - Never stamp heavy dark metadata badges (`PNG · 1024×768`) on top of user photos/screenshots; move metadata cleanly beneath the frame.
   - Place hover actions **above/outside** cards or use `.sk-hud-bar` (dark frosted glass) so controls stay legible on both pure-white and pure-black user images.
3. **WebView2 / Chromium Razor-Sharp Rendering**:
   - Keep resting text/image cards **horizontal (`0deg`)** at **integer pixel coordinates** (`translate(Math.round(x)px, Math.round(y)px)`).
   - Never leave `will-change: transform` or fractional `scale(0.99)` active on idle containers — snap near-100% zoom (`>= 0.94`) to exact `1` so screenshots and text render 1:1 sharp.
4. **Theme-Native Colors (Zero Hardcoded Light/Dark Hexes)**:
   - Never hardcode `#ffffff`, `#000000`, `#121214` on `body`, containers, or text — always use `--spark-*` semantic tokens and `.sk-stage-clean / grid / dots`.
   - Ban generic purple/indigo neon gradients and glowing drop-shadows.
5. **Surface-Aware Layout (`data-spark-surface`)**:
   - Flint sets `<html data-spark-surface="stage | tile | pip | inline | tab | window | widget">`.
   - Put the working UI above the fold in `inline` and `tile` surfaces; mark secondary chrome with `.sk-full-only`.

## 4. Built-in Offline Spark UI Kit v2 (Zero-Dependency)

Flint injects `spark-ui.css` and `window.sparkUI` into every Spark:

### Semantic CSS Variables
- Surfaces & hairlines: `--spark-bg`, `--spark-surface`, `--spark-surface-subtle`, `--spark-surface-elevated`, `--spark-glass-bg`, `--spark-hairline`
- Text: `--spark-text`, `--spark-text-secondary`, `--spark-text-muted`, `--spark-text-on-accent`
- Accent & status: `--spark-accent`, `--spark-accent-hover`, `--spark-success`, `--spark-warning`, `--spark-error`, `--spark-info`
- Elevation & motion (Open Props-calibrated): `--spark-shadow-xs`, `--spark-shadow-sm`, `--spark-shadow-card`, `--spark-shadow-elevated`, `--spark-shadow-float`, `--spark-shadow-hud`, `--spark-ease-out`, `--spark-ease-spring`
- Typography & spacing: `--spark-font-sans`, `--spark-font-mono`, `--spark-radius-sm`, `--spark-radius`, `--spark-radius-lg`, `--spark-space-1`..`6`

### High-Craft `.sk-*` Primitives
- **Studio Archetypes**: `.sk-stage-clean`, `.sk-stage-grid`, `.sk-stage-dots`, `.sk-island` (+ `.sk-island-sep`), `.sk-hud-bar` (+ `.sk-hud-btn`), `.sk-popover-anchor` + `.sk-popover`, `.sk-floating-dock`, `.sk-command-bar` (+ `.sk-command-input`), `.sk-studio` (`.sk-studio-sidebar`, `.sk-studio-main`, `.sk-studio-inspector`, `.sk-nav-item`), `.sk-masonry` (+ `.sk-masonry-item`), `.sk-kbd`
- **Core Layout & Controls**: `.sk-app`, `.sk-container` (`-sm`/`-lg`), `.sk-header`, `.sk-title`, `.sk-subtitle`, `.sk-section-title`, `.sk-row`, `.sk-row-between`, `.sk-col`, `.sk-grid`, `.sk-split`, `.sk-card`, `.sk-panel`, `.sk-kpi`, `.sk-btn` (`-primary`/`-ghost`/`-danger`/`-sm`/`-icon`), `.sk-input`, `.sk-select`, `.sk-textarea`, `.sk-range`, `.sk-switch`, `.sk-tabs` + `.sk-tab`, `.sk-badge`, `.sk-list`, `.sk-table`, `.sk-empty`, `.sk-code`, `.sk-full-only`, `.sk-inline-only`, `.sk-num`, `.sk-mono`

### Runtime Helper (`window.sparkUI`)
- `window.sparkUI.icon(name, size?)` — crisp `1.68px` inline SVGs (50+ desktop icons including `clipboardPaste`, `imagePlus`, `folderPlus`, `stickyNote`, `tidy`, `crop`, `rotateCw`, `locate`, `expand`, `gridDense`, `gridLarge`, `fitFrame`, `checkSquare`, `more`, `layers`, plus standard icons).
- `window.sparkUI.emptyArt(kind)` — tasteful multi-layer vector empty-state illustration (`'board' | 'document' | 'chart'`).
- `window.sparkUI.toast(message, tone?, durationMs?)` — non-blocking toast (`'success' | 'warning' | 'error'`).
- `window.sparkUI.surface` — current surface (`'inline' | 'tab' | 'window' | 'widget'`).

## 5. Spark 3.0 Multi-Surface SDK & Agent Interoperability

Declare supported surfaces and capabilities in `meta.json` under optional `spark_surfaces`:
- `surfaces`: `["stage", "tile", "pip", "island", "sidebar_widget", "command"]`
- `background_audio`: `true` when the Spark should remain alive in the hidden keep-alive slot across scene switches.
- `media_webview`: `true` when the Spark embeds external video/web pages via native media viewport or PiP.
- `commands`: `[{ id, title, description, action, surface, keywords }]` indexed directly in Global Search (`Ctrl+K`).
- `agent_tools`: `[{ name, description, parameters }]` exposed for bidirectional AI assistant control.

### Host Surface & AI Bridges (`window.sparkSurface` & `window.sparkAgentTools`)
- `window.sparkSurface.mountTile({ title? })` / `openStage()` — move or open the Spark in workbench split tiles or main stage.
- `window.sparkSurface.openPip({ url?, title?, corner? })` / `snapPip('tl'|'tr'|'bl'|'br')` / `closePip()` — control the independent always-on-top 4-corner magnetic PiP window.
- `window.sparkSurface.openMedia(url, title?)` — open an external media URL in Flint's native child WebView viewport.
- `window.sparkSurface.updateIsland({ title, subtitle?, accentHex?, playing?, progress?, timeText?, spectrum?, actions? })` / `clearIsland()` — project live state into the top floating Island capsule (zero extra iframes).
- `window.sparkSurface.updateSidebarWidget({ title, subtitle?, accentHex?, playing?, progress?, spectrum?, primaryAction? })` / `clearSidebarWidget()` — project a compact 44px strip at the bottom of the navigation sidebar.
- `window.sparkSurface.setKeepAlive(enabled, reason?)` — retain background execution across scene switches.
- `window.sparkSurface.sendToChat(text)` / `saveMemory(text, { scope?, tags? })` — push Spark output directly into the active AI session or Memory 2.0.
- `window.sparkAgentTools.register({ appId?, observe, tools })` — one-line registration that wires `MiniAppAgentBridge` (`observe` / `act`), `Ctrl+K` commands, and Island/Sidebar action buttons to the exact same handler map.
- Persist state via `await window.app.storage.get(key)` / `set(key, value)` or `localStorage` under the isolated `spark://<id>.localhost/` origin.
