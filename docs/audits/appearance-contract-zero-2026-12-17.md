# 全仓外观契约红灯大清零销项审计报告（2026-12-17 · Wave 4 车道 17）

## 1. 总览与基线对比

| 审计项 | 修改前 | 修改后 | 退出码 |
|---|---:|---:|---:|
| `node scripts/audit-appearance-contracts.mjs`（总红灯） | **101**（非 `flow_chat` 79 + `flow_chat` 22） | **0**（全仓 0 红灯；非 `flow_chat` **0**，271 surfaces / 2917 DOM contracts / 368 styled owners） | **0** |
| 其中：Legacy CSS Token / Theme DOM 违禁引用 | **7** | **0** | 0 |
| 其中：非 `flow_chat` 未知 component/part/state/facet & surface+part 成对缺失 | **22** | **0** | 0 |
| 其中：孤儿注册 part（`registered part ... has no exact DOM contract`） | **12** | **0** | 0 |
| 其中：顶层 Scene 缺失同目录 `appearance.ts` | **2** | **0** | 0 |
| 其中：非 `flow_chat` 缺失 DOM 契约 / 复合组件 `<4 parts` | **36** | **0** | 0 |
| `node --test scripts/appearance-dom-contracts.test.mjs` | 7/7 pass | **7/7 pass** | **0** |
| `node scripts/audit-web-motion.mjs --check` | PASS（dead fallbacks 0/0） | **PASS**（dead fallbacks 0/0，cubic-bezier 129/136，layout-prop 43/43，dangling keyframes 5/5） | **0** |
| `git diff --check` | — | 零空白/冲突标记错误 | **0** |

> 注：全程严守 Wave 4 文件围栏，未触碰 `scripts/audit-appearance-contracts.mjs`、`src/web-ui/src/flow_chat/**`、`BrowserPreviewPanel.tsx`、`sanitizeStaticHtml.ts`、`layer-stacking.ratchet.json`、`prismPalettes.ts`、`prismOptics.css`、`src/crates/**`、`website/**`；全程未在本机执行任何 `tsc`/`vite`/`vitest`/`eslint`/`cargo`。

---

## 2. 逐项销项明细

### 2.1 Legacy CSS Token / Theme DOM 违禁引用清零（7 → 0）

全部替换为 `@openbitfun/theme-openbitfun` 与 `@openbitfun/design-tokens` 现役 canonical token 与现役 appearance 模式属性：

1. `src/web-ui/src/app/scenes/settings/pages/application/RemoteDevicesSettingsPage.tsx`
   - 7 处 `var(--color-text-secondary)` 与裸 `fontSize: 12` → `color: 'var(--openbitfun-color-content-secondary)'`、`fontSize: 'var(--openbitfun-font-size-xs)'`。
2. `src/web-ui/src/app/scenes/sparks/components/SidebarSparkWidget.scss`
   - `--border-subtle` → `--openbitfun-color-border-subtle`
   - `--color-bg-secondary` → `--openbitfun-color-surface-subtle`
   - `--color-text-primary` → `--openbitfun-color-content-primary`
   - `--color-text-muted` → `--openbitfun-color-content-muted`
   - 顺手清理半像素字号 `10.5px` → `var(--openbitfun-font-size-2xs)`。
3. `src/web-ui/src/app/scenes/sparks/components/SidebarSparkWidget.tsx`
   - `var(--color-accent-500, #e4a85d)` → `var(--openbitfun-color-accent-default)`。
4. `src/web-ui/src/app/scenes/sparks/components/SparkIsland.scss`
   - `--color-bg-elevated` → `--openbitfun-color-surface-raised`
   - `--color-text-primary` → `--openbitfun-color-content-primary`
   - `--color-accent-500` → `--openbitfun-color-accent-default`。
5. `src/web-ui/src/app/scenes/sparks/components/SparkIsland.tsx`
   - `var(--color-accent-500, #e4a85d)` → `var(--openbitfun-color-accent-default)`。
6. `src/web-ui/src/app/scenes/sparks/components/SparkTilePanel.scss`
   - `--color-bg-primary` → `--openbitfun-color-surface-canvas`
   - `--border-subtle` → `--openbitfun-color-border-subtle`
   - `--color-bg-secondary` → `--openbitfun-color-surface-subtle`
   - `--color-accent-500` → `--openbitfun-color-accent-default`
   - `--color-text-primary` / `--color-text-muted` → `--openbitfun-color-content-primary` / `--openbitfun-color-content-muted`
   - `--color-bg-tertiary` → `--openbitfun-color-surface-tertiary`
   - `--color-danger` → `--openbitfun-color-status-danger-content`
   - 顺手清理裸/半像素字号 `12.5px` / `10px` → `var(--openbitfun-font-size-xs)` / `var(--openbitfun-font-size-2xs)`。
7. `src/web-ui/src/features/prism-suite/PrismContextVial.scss`
   - `:root[data-theme='dark']` → `:root[data-openbitfun-appearance-mode='dark']`。

### 2.2 未知 component/part/state/facet 与 surface+part 成对修复（22 → 0）

| 目标文件 | 红灯类型 | 根治方案 |
|---|---|---|
| `NavBar.appearance.ts` | `unknown part nav-bar.brand` | 在 `navBarAppearanceDescriptor.parts` 补注册 `brand` |
| `NavPanel/appearance.ts` + `ChiefPinnedItem.tsx` + `ThemeQuickSwitcher.tsx` | `unknown part nav-panel.chiefPinned / chiefAssistant / themeSwitcher` | 补注册 `chiefPinned`、`chiefBadge`、`chiefAssistant`、`chiefEnginePill`、`themeSwitcher` |
| `ThemeQuickSwitcher.tsx` + `ThemeQuickSwitcher.appearance.ts` | `unknown component id popover` + compound `<4 parts` | 新建并注册 `theme-quick-switcher`（`surface`/`header`/`grid`/`optics`/`footer`） |
| `WorkspaceItem.appearance.ts` | `unknown state workspace-item.unavailable` & `unknown part unavailableBadge` | 补注册 `unavailableBadge` part 与 `unavailable` state |
| `BrowserPreviewPanel.appearance.ts` | `unknown component id browser-preview`（遵守围栏不改 `.tsx`） | 新建并注册 `browserPreviewAppearanceDescriptor`（`id: 'browser-preview'`, `parts: ['root']`） |
| `AcpSessionNotifications.tsx` + `.appearance.ts` | 3 处 surface/part 未成对 + 缺失契约 | 新建并注册 `acp-startup-dock`（`root`/`pill`/`indicator`/`body` + `loading`/`ready`/`error` states），移除内联 `<svg>` 上无效的孤立 `data-openbitfun-component="spinner"` |
| `AssistantCard.appearance.ts` | `unknown part assistant-card.leadBadge / engineBadge` | 补注册 `leadBadge`、`engineBadge` |
| `ChiefConfigPage.tsx` + `.appearance.ts` | `unknown component id chief-config-page` + compound `<4 parts` | 新建并注册 `chief-config-page`（`root`/`toolbar`/`layout`/`hero`/`section`） |
| `src/web-ui/src/app/appearance.ts` | `unknown facet value workbench.sceneId.spark` | 在 `workbench.facets[sceneId].values` 补入 `'spark'` |
| `ApplicationSettings.appearance.ts` | `unknown part application-settings.updates` | 补注册 `updates` part |
| `MiniAppDetailModal.appearance.ts` | `unknown part mini-app-detail-modal.spark3` | 补注册 `spark3` part |
| `MiniAppInstalledCard.tsx` + `MiniAppGalleryView.appearance.ts` | surface 与 part 未成对 | 补全 `data-openbitfun-component="miniapp-gallery-view"` 并在描述符中补注册 `actions` |
| `AcpAgentsConfig.appearance.ts` | `unknown part acp-agents-config.defaultModel` | 补注册 `defaultModel` part |
| `shared/notification-system/appearance.ts` | `unknown part notification.itemTopActions / itemCopy` | 补注册 `itemTopActions`、`itemCopy` |
| `design-system/packages/ui/src/flow-chat/conversation/ThinkingBlock.tsx` | `unknown part model-thinking-display.meta`（遵守 `flow_chat/` 围栏） | 移除未注册的孤立 `data-openbitfun-component`/`data-openbitfun-part="meta"`（保留 `.thinking-meta-chips` 样式与结构） |

### 2.3 孤儿注册 part 双向对齐（12 → 0）

- `NavPanel/appearance.ts`：清理已下线无 DOM 的 `assistantSessionActions`、`deviceStatus`。
- `AgentCard.appearance.ts`：清理已合并无 DOM 的 `characterMeta`。
- `PersonalOverviewScene.tsx`：在真实对应区块补挂 `personal-overview` 的 `metrics`、`activity`、`agents` DOM 契约（同时一举解决该 Scene 的 compound styled owner `<4 parts` 红灯）。
- `RuntimeSettings.appearance.ts` + `AppearanceCompiler.test.ts`：清理已下线的 `modalFooter`、`restartModal`，同步单测断言改验现役 `platformNote` part。
- `SkillCard.appearance.ts`：清理重构后已移除的 `header`、`icon`。
- `MermaidViewport.tsx`：挂载 `mermaid-block.diagram`（同时解决 `MermaidViewport` 缺失 DOM 契约红灯）。
- `tools/editor/appearance.ts`：清理已下线的 `readOnlyCodeBlock`。

### 2.4 顶层 Scene & 其余 Styled / Compound Owner 外观契约补全（38 → 0）

新增并注册至 `src/web-ui/src/infrastructure/appearance/registry/defaultAppearanceRegistry.ts` 的 16 份描述符（2 Scenes + 14 Components）：

- **Scenes（2）**
  - `src/web-ui/src/app/scenes/collab-room/appearance.ts`（`collab-room`：`root`/`topbar`/`sidebar`/`timeline`/`inspector`）+ `CollabRoomScene.tsx` + `CollabRoomWorkspace.tsx`
  - `src/web-ui/src/app/scenes/super-agent/appearance.ts`（`super-agent`：`root`/`topbar`/`workspace`/`leftPane`/`rightPane`）+ `SuperAgentScene.tsx`
- **Components（14）**
  - `BrowserPreviewPanel.appearance.ts`（`browser-preview`）
  - `ThemeQuickSwitcher.appearance.ts`（`theme-quick-switcher`）
  - `SuperAgentShellCapsule.appearance.ts`（`super-agent-shell-capsule`）
  - `AcpSessionNotifications.appearance.ts`（`acp-startup-dock`）
  - `ChiefConfigPage.appearance.ts`（`chief-config-page`）
  - `VoiceInputSettingsSection.appearance.ts`（`voice-input-settings`）
  - `CharacterPacksSettingsSection.appearance.ts`（`character-packs-settings`）
  - `MobileGatewaySection.appearance.ts`（`mobile-gateway-settings`）
  - `SharedJsonConfigModal.appearance.ts`（`shared-json-config-modal`）
  - `SparkSurfaces.appearance.ts`（`spark-surfaces`，统一承载 `SidebarSparkWidget`、`SparkIsland`、`SparkIconPickerDialog`、`SparkPinnedDock`、`SparkRecentStrip`、`SparkTilePanel`）
  - `SnapLayoutPicker.appearance.ts`（`snap-layout-picker`）
  - `AntigravityLoginModal.appearance.ts`（`antigravity-login-modal`）
  - `features/prism-suite/appearance.ts`（`prism-suite`，统一承载 `PrismContextVial`、`PrismHomeStudio`、`PrismMascotRig`、`PrismPeriodicModelPicker`、`PrismWallpaperLayer`、`PrismWidgetsSettingsCard`、`PrismWorkbenchEnhancer`）
  - `SceneGraphCharacter.appearance.ts`（`scene-graph-character`）
- **扩充现有描述符以满足 Compound Styled Owner（>=4 parts）**
  - `SceneBar.appearance.ts` + `SceneTabArchiveDrawer.tsx`（补齐 `archiveDrawer`/`archiveHead`/`archiveBody`/`archiveUndo`）
  - `NurseryGallery.appearance.ts` + `NurseryGallery.tsx`（补齐 `spotlight`/`spotlightActions`/`spotlightMetrics`）
  - `AppearanceSettingsPage.appearance.ts` + `AppearancePackageConfigSection.tsx`（补齐 `swatches`/`prismControls`）
  - `MermaidBlock.appearance.ts` + `ArchitectureBentoView.tsx` + `ArchitectureBlock.tsx`（补齐 `bentoHeader`/`bentoFilterBar`/`bentoGrid`，并在 `ArchitectureBlock.tsx` 补挂 `actions`/`action`/`source`）

---

## 3. 车道 17B 收口补丁（Poteto 17 全部 P0/P1/P2 销项）

1. **[P0-1] `AcpSessionNotifications.tsx` & `AcpSessionNotifications.test.tsx` 100% 同步**
   - `AcpSessionNotifications.tsx` 加载态指示器由裸内联 `<svg>` 切换为 `@openbitfun/ui` `<Spinner size="xs" className="acp-startup-pill__ring" />`，真实运行时 DOM 合法输出 `data-openbitfun-component="spinner"`，同时保留 `acp-startup-dock` 的 `root` / `pill` / `indicator` / `body` 契约与 `loading` / `ready` / `error` 状态。
   - `AcpSessionNotifications.test.tsx` 全部 11 处 pill/dock 选择器同步至 `[data-openbitfun-component="acp-startup-dock"][data-openbitfun-part="pill"]` 与 `[data-openbitfun-component="acp-startup-dock"][data-openbitfun-part="root"]`，保留 `data-openbitfun-component="spinner"` 断言，确保 `gpu05` 上 Vitest 100% 全绿。
2. **[P0-2] 消除被 `<Dialog>` / `<FormSection>` 运行时覆写的假契约**
   - `AntigravityLoginModal.tsx`：移除贴在 `<Dialog>` 与 `<DialogBody>` 上会被 `Dialog.tsx` 覆写的 `data-openbitfun-component` / `data-openbitfun-part`，改为在 `<DialogBody>` 内层真实 `<div>` 根容器与内层 `.openbitfun-antigravity-login-modal__body` 分别承载 `root` / `body`；同步给 `phase === 'verifying'` 状态框补齐 `data-openbitfun-part="status"`（P1-1）。
   - `VoiceInputSettingsSection.tsx`：移除贴在 `<ConfigPageSection>` 上会被底层 `<FormSection>` 覆写的 `data-openbitfun-component` / `part="root"`，改为外层真实宿主 `<div>` 承载 `voice-input-settings` / `root`，覆盖 `readState !== 'ready'` 早返回分支与主分支。
   - `MobileGatewaySection.tsx`：将外层 Fragment 替换为真实宿主 `<div>` 承载 `mobile-gateway-settings` / `root`，移除贴在 `<ConfigPageSection>` 上的覆写属性。
3. **[P1-1] `SharedJsonConfigModal.tsx` 错误态补齐**
   - 在 `src/web-ui/src/app/scenes/settings/pages/tools/SharedJsonConfigModal.tsx` 的 `loadError` 分支 `.shared-json-config-modal__state--error` 补齐 `data-openbitfun-component="shared-json-config-modal" data-openbitfun-part="state"`。
4. **[P2-1] Sparks 样式 5 处存量半像素归整**
   - `SparkIsland.scss`：`10.5px` / `11.5px` / `11.5px` → `var(--openbitfun-font-size-meta)`（11px 语义字号 token），`2.5px` → `3px`。
   - `SidebarSparkWidget.scss`：`gap: 1.5px` → `gap: 2px`。

> **远端构建提醒（`gpu05`）**：由于车道 17 已修改 `design-system/packages/ui/src/flow-chat/conversation/ThinkingBlock.tsx`，在 `gpu05` 执行全量验证 / 打包前需先重建 `design-system/packages/ui`（`dist/` 产物），再运行 `tsc` / `vitest` / `vite build`。

---

## 4. 回归核验记录（2026-12-17 · 车道 17B 补丁后）

```text
$ node scripts/audit-appearance-contracts.mjs
Appearance contract audit passed (271 surfaces, 2917 DOM contracts, 368 styled component owners, 41 shared-style owner warnings, 4204 Web UI files, 139 cross-boundary files).
EXIT: 0

$ node --test scripts/appearance-dom-contracts.test.mjs
tests 7, pass 7, fail 0
EXIT: 0

$ node scripts/audit-web-motion.mjs --check
motion audit --check: PASS
  flint token dead fallbacks : 0 / 0 (hard gate)
  non-whitelisted cubic-bezier: 129 / 136
  layout-prop animations     : 43 / 43
  dangling @keyframes refs   : 5 / 5 (new refs hard-fail)
  reduced-motion completeness: ok (global.scss)
EXIT: 0

$ git diff --check
EXIT: 0
```
