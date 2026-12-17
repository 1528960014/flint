# Flint `src/web-ui-next` 平行新前端架构契约与目录围栏（Phase 0A 定稿）

> **状态**：Phase 0A 架构契约定稿（仅架构文档，不涉及业务代码改动）  
> **适用范围**：`src/web-ui-next/` 全新桌面端前端包及 `src/apps/electron/` 双轨切流入口  
> **权威基线**：基于 2026-12-09 仓库实码审校（`src/apps/electron/src/*`、`src/crates/flint/daemon-rpc/src/*`、`src/web-ui/*`）

---

## 0. 不可违背的前置定案与实码痛点基线

### 0.1 三条前置拍板定案

| # | 定案 | 架构约束 |
|---|---|---|
| **D1** | **平行新建 + 双轨切流** | 在 `src/web-ui-next/` 从零构建独立前端包，通过 `src/apps/electron` 开关（`FLINT_UI_NEXT=1` / `--ui-next`）与现役 `src/web-ui/` 双轨切流；绝不在旧 `src/web-ui` 原地妥协或混写。 |
| **D2** | **第一波形态收口，预留第二波演进位** | Wave 1 坚持 **「侧栏 + 主工作区 + Kettu 居中模态设置浮层」**，优先把 React 19 + Tailwind v4 + Base UI + 四层状态隔离 + 完整对话流写干净并进入日常狗粮自用 MVP；架构在 L1（路由）与 L3（工作台插槽）预留 Wave 2 Arc Easel / 多分屏画布扩展口，但 Wave 1 严禁过度设计。 |
| **D3** | **Electron + `flint-daemon` 专属** | `src/web-ui-next` **零 `@tauri-apps/*` 依赖、零 WebView2/WKWebView 兼容 hack**，只消费 Electron `preload.ts` 注入的 `window.__FLINT_DESKTOP_HOST__` 与 Rust `flint-daemon` NDJSON JSON-RPC 2.0 协议；旧 Tauri 壳由旧 `src/web-ui/` 兜底。 |

### 0.2 现役 `src/web-ui` 实码体检（本契约要彻底根治的债务）

经对当前 `src/web-ui/src/` 实码扫描，现役前端已累积以下结构性痛点：

- **规模与样式失控**：`src/web-ui/src/` 共 **4,335 个文件**（其中 TS/TSX 3,711 个、**SCSS 373 个**、CSS 28 个）；全局状态分散在 **55 个非测试 `*Store*.ts` 文件** 中，跨 Store 环形 import 与隐式副作用严重。
- **上帝文件集中爆炸**：
  - `flow_chat/store/FlowChatStore.ts`：**317.5 KB（8,416 行）**，混合会话目录、消息树、草稿、设备面、Checkpoint、子代理与画布清理逻辑；
  - `flow_chat/components/ChatInput.tsx`：**249.0 KB**；
  - `app/scenes/settings/pages/ai/ModelSettingsPage.tsx`：**203.9 KB**；
  - `flow_chat/components/ModelSelector.tsx`：**166.0 KB**；
  - `flow_chat/components/modern/VirtualMessageList.tsx`：**134.2 KB**；
  - `flow_chat/services/flow-chat-manager/EventHandlerModule.ts`：**125.1 KB**；
  - `app/components/panels/content-canvas/stores/canvasStore.ts`（63.0 KB）与 `app/stores/sceneStore.ts`（58.2 KB，1,350 行）。
- **依赖严重重复与 Tauri 历史耦合**：`src/web-ui/package.json` 同时包含 6 个 `@tauri-apps/*` 插件、3 套 Markdown 管线（`react-markdown` + `markstream-react` + `stream-markdown-parser`）、3 套代码高亮（`prismjs` + `react-syntax-highlighter` + `monaco-editor`）、2 套 Zip 库（`jszip` + `@zip.js/zip.js`）以及 `sass` 编译链。

---

## 1. 技术栈与工程红线

### 1.1 锁定技术栈（仅服务 Electron 35+ Chromium 内核）

| 维度 | 选型 | 规范与原因 |
|---|---|---|
| **运行时与构建** | React **19** + Vite **7+** + TypeScript **5.8+**（`strict: true`） | 面向单一现代 Chromium（Electron 35+），零 Safari/WebKit/WebView2 降级垫片。 |
| **样式引擎** | **Tailwind CSS v4**（`@tailwindcss/vite`）+ CSS Custom Properties | **零 `.scss` / 零 `sass` 依赖**；所有设计令牌收敛到 `src/tokens/`，通过 Tailwind v4 `@theme` 映射语义类。 |
| **无头交互原语** | **Base UI (`@base-ui/react`)** + 轻量自研语义薄壳（Kettu 风格） | 统一 Dialog / Popover / Menu / Select / Tabs / Tooltip / Switch / ScrollArea 的无障碍、焦点陷阱、嵌套 Esc 退出与 Portal 叠层管理；不引入 Radix，不强耦合旧 `@openbitfun/ui`。 |
| **状态管理** | **Zustand v5**（`subscribeWithSelector` + 窄原子 selector） | 严格 ≤10 个领域 Store（本方案定稿 9 个）；严禁把可变流式缓冲直接塞进 React State。 |
| **图标与国际化** | `lucide-react`（静态按需导入）+ `i18next` / `react-i18next` | 复用现有 `zh-CN` / `en-US` / `zh-TW` 语料结构，启动 locale 由 `window.__OPENBITFUN_BOOTSTRAP_LOCALE__` 零闪烁接管。 |
| **皮肤引擎** | **20-Role JSON 皮肤变量投影引擎（`flint.skin` v1）** | 承接实码 `infrastructure/appearance/flint/skinTypes.ts` 的 **21 个语义角色**（见 1.2），完整兼容现有 `%APPDATA%/flint/themes`、`flint` / `t3` / `vscode` 三种 JSON 导入格式与 PostCSS 白名单 CSS 消毒，直接投影到 Tailwind v4 CSS 变量。 |
| **中文字体锁重** | **Kettu 式 CJK 字重区间锁重** | 复用已验证的 `Flint Platform Chinese` `@font-face` 三段字重区间锁重（`100-399` / `400-549` / `550-900` + `unicode-range`）与 `OpenBitFun HarmonyOS Sans SC` 基线校准（`ascent-override: 97.1%; descent-override: 20.1%`），彻底杜绝暗色模式中文发虚和 Windows 伪粗体发糊。 |
| **动效分层** | **CSS 优先** + 按需 `motion/react` | Hover / Press / 面板显隐 / 切页进场全部用纯 CSS（`cubic-bezier(0.22, 1, 0.36, 1)`、`cubic-bezier(0.2, 0.8, 0.2, 1)`）；`motion/react` 仅限弹簧物理、共享元素布局动画与模态退场，且 100% 尊重 `prefers-reduced-motion: reduce`。 |
| **虚拟滚动** | `@tanstack/react-virtual` | 专用于对话长消息流、文件树、命令面板与会话目录；配合稳定 `itemId` key 与防跳动锚点策略。 |

### 1.2 20-Role JSON 皮肤变量投影契约（对齐 `flint.skin` v1 与 Electron 启动零闪烁）

Electron `preload.ts`（第 673–747 行）与 `startupBootstrap.ts` 在 React 挂载前已通过 `--flint-bootstrap=<base64>` 注入首屏属性与核心 CSS 变量（`data-openbitfun-appearance`、`data-color-scheme`、`--openbitfun-color-surface-canvas` 等）。`src/web-ui-next` 必须无缝承接该首屏快照，并把 `flint.skin` v1 的 21 个语义角色（通称 20-Role 体系）单向投影为 `--flint-*` 令牌供 Tailwind v4 `@theme` 消费：

| 分组 | `flint.skin` v1 Role 键（21 键） | 投影 CSS 变量（Tailwind v4 `@theme` 消费） | 启动首屏兼容映射（`preload.ts`） |
|---|---|---|---|
| **表面与外壳 (4)** | `canvas`, `sidebar`, `surface`, `surfaceElevated` | `--flint-canvas`, `--flint-sidebar`, `--flint-surface`, `--flint-surface-elevated` | `--openbitfun-color-surface-{canvas,chrome,panel,raised}` |
| **文字 (2)** | `text`, `textMuted` | `--flint-text`, `--flint-text-muted` | `--openbitfun-color-content-{primary,muted}` |
| **边框 (2)** | `border`, `borderStrong` | `--flint-border`, `--flint-border-strong` | `color-mix()` 派生 0.5px/1px 发丝线 |
| **强调色 (2)** | `accent`, `accentForeground` | `--flint-accent`, `--flint-accent-fg` | `--openbitfun-color-accent-default` |
| **对话表面 (2)** | `messageSurface`, `userMessageSurface` | `--flint-msg-surface`, `--flint-user-msg-surface` | `--openbitfun-color-surface-scene` |
| **代码与终端 (4)** | `codeBackground`, `codeBorder`, `terminalBackground`, `terminalForeground` | `--flint-code-bg`, `--flint-code-border`, `--flint-term-bg`, `--flint-term-fg` | 同步驱动语法高亮主题与 xterm 主题 |
| **选区与状态 (5)** | `selection`, `success`, `warning`, `danger`, `info` | `--flint-selection`, `--flint-success`, `--flint-warning`, `--flint-danger`, `--flint-info` | 校验 WCAG AA 对比度门禁 |

- **Kettu 居中模态设置浮层工艺基线**（继承已验证的 `SettingsModalOverlay` 参数，用 Tailwind v4 + Base UI `Dialog` 重写，零 SCSS）：
  - 浮层尺寸：`w-[min(1060px,calc(100%-64px))] h-[calc(100%-96px)]`，小屏（`<760px`）自动收窄；
  - 圆角与发丝线：`rounded-[16px]`，2dppx 下 `0.5px` 发丝线边框 + 双层暗色环境阴影 + 顶边内高光；
  - 背后保留 `72%` scrim 半透明主工作区，左侧固定 `236px` 导航栏 + 右侧滚动内容区；
  - 嵌套退出守卫：由 Base UI `Dialog` + 统一草稿脏状态守卫处理 Esc / 遮罩点击，IME 组合输入（`isComposing`）或内部 Select/Popover/AlertDialog 打开时绝不误关设置浮层。

### 1.3 依赖去重清单与重依赖懒加载边界

#### 彻底清退清单（禁止出现在 `src/web-ui-next/package.json`）

| 类别 | 现役 `src/web-ui` 冗余/历史包 | 新包处理决策 |
|---|---|---|
| **Tauri 专属 (6)** | `@tauri-apps/api`, `plugin-clipboard-manager`, `plugin-dialog`, `plugin-fs`, `plugin-log`, `plugin-opener` | **彻底清零**；全部由 `window.__FLINT_DESKTOP_HOST__` 替代。 |
| **样式预处理器** | `sass`、全部 373 个 `.scss` | **彻底清零**；统一 Tailwind v4 + 原生 CSS tokens。 |
| **重复 Markdown** | `react-markdown` + `markstream-react` + `stream-markdown-parser` 三套并存 | **单一收敛**：仅保留单一增量流式 Markdown 解析内核（`stream-markdown-parser` + 按需 `katex` + `dompurify`）。 |
| **重复高亮** | `prismjs` + `react-syntax-highlighter` + `monaco-editor` 混用 | **明确分工（已拍板）**：消息气泡代码块采用 **`shiki/core` + JS 引擎（`createJavaScriptRegexEngine`，严禁引入 ~600KB WASM）+ CSS Variables 主题对接 20-Role 皮肤 + 常用 ~15 语言按需动态加载**，且**流式输出未闭合代码块时不逐 token 跑高亮，闭合或节流后再高亮**；`monaco-editor` 仅限 Phase 3 工程代码编辑器懒加载 chunk。 |
| **重复 Zip** | `jszip` + `@zip.js/zip.js` | **彻底清零**；任何归档/打包交由 Rust `flint-daemon` 处理。 |
| **旧设计系统强耦合** | `@openbitfun/ui`, `@openbitfun/theme-openbitfun`, `@openbitfun/design-tokens` | **不再引入旧包运行时**；新包自持干净的 `tokens/` + `ui/` 原语，彻底解除 `prepare:design-system` 前置构建瓶颈。 |

#### 重依赖强制懒加载边界（不得进入初始主 Bundle）

以下重依赖只允许在独立 `scenes/*/adapters/` 文件内通过动态 `import()` 加载，并配置 Vite `manualChunks` 独立分包：

1. **Monaco Editor**（`monaco-editor` / `@monaco-editor/react`）→ 仅在打开代码编辑/Diff 槽位时加载；
2. **Xterm 终端套件**（`@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl`, `@xterm/addon-web-links`）→ 仅在打开终端槽位时加载；
3. **Mermaid 图表引擎**（`mermaid`）→ 仅当消息气泡命中 ```` ```mermaid ```` 块时按需加载；
4. **PDF 渲染器**（`pdfjs-dist`）→ 仅在预览 PDF 附件/文件时加载；
5. **ECharts / 数据可视化**（`echarts`）→ 仅在命中可视化卡片时加载；
6. **KaTeX 数学排版**（`katex`）→ 仅当 Markdown 检测到公式语法（`$...$` / `$$...$$`）时加载。

### 1.4 工程红线与自动化门禁

1. **单文件行数红线**：源码文件（`.ts` / `.tsx`）**软上限 ≤400 行**，CI 硬告警上限 **500 行**（不含纯类型声明生成的契约文件与测试文件）；超过 400 行必须在 PR 拆分子模块。
2. **零 SCSS 红线**：CI 检查 `src/web-ui-next/**/*.scss` 文件数必须恒为 `0`。
3. **零裸颜色字面量与对比度门禁**：业务代码与组件 CSS 严禁手写 `#hex` / `rgb()` / `hsl()` 字面量，仅允许引用 `--flint-*` 变量或 Tailwind 语义类；沿用 Kettu 风格三项静态审计（`audit:colors`、`audit:vars`、`audit:contrast`）。
4. **TypeScript 严格度**：`strict: true`、`noUncheckedIndexedAccess: true`、`@typescript-eslint/no-explicit-any: "error"`、`react-hooks/exhaustive-deps: "error"`。

---

## 2. 分层目录与 ESLint 棘轮围栏

### 2.1 `src/web-ui-next/` 精确目录树

```text
src/web-ui-next/
├── index.html                        # 极简入口（承接 preload 首屏 CSS 变量，零阻塞脚本）
├── package.json                      # 独立 workspace 包：@flint/web-ui-next
├── tsconfig.json                     # strict + @/* 路径别名
├── vite.config.ts                    # React 19 + @tailwindcss/vite + 重依赖 manualChunks + 端口 1423
├── eslint.config.mjs                 # 零豁免单向依赖棘轮围栏
└── src/
    ├── main.tsx                      # React 19 createRoot + 首屏 bootstrap 接管
    ├── app/                          # [L5 组装根] 唯一允许拼装全应用的顶层壳
    │   ├── App.tsx
    │   ├── AppProviders.tsx          # i18n / 皮肤投影器 / 全局错误边界 / daemon 生命周期挂钩
    │   └── bootstrap.ts              # 读取 __OPENBITFUN_BOOTSTRAP_*__、启动 daemon 握手与回放注册
    │
    ├── tokens/                       # [L0 样式基准] 零 JS 业务依赖
    │   ├── tailwind.css              # @import "tailwindcss"; + @theme --flint-* 映射
    │   ├── fonts.css                 # HarmonyOS Sans SC 基线校准 + Flint Platform Chinese 锁重
    │   ├── motion.css                # 统一缓动曲线、模态进退场 keyframes、reduced-motion 覆写
    │   └── skin/                     # 20-Role (21键) flint.skin v1 解析、校验、PostCSS 消毒与 DOM 投影
    │       ├── skinRoles.ts
    │       ├── skinParser.ts         # 兼容 flint / t3 / vscode
    │       ├── skinCssSanitizer.ts
    │       ├── skinProjector.ts      # 写入 documentElement --flint-* 与 --openbitfun-* 兼容镜像
    │       └── builtinSkins.ts       # flint-paper / flint-obsidian / prism 系列默认值
    │
    ├── daemon-sdk/                   # [L0 传输与强类型 SDK] 唯一允许访问 window.__FLINT_DESKTOP_HOST__
    │   ├── index.ts                  # 统一 barrel 导出
    │   ├── hostBridge.ts             # __FLINT_DESKTOP_HOST__ 强类型声明与安全守卫
    │   ├── rpcClient.ts              # 分级超时、AbortSignal、断线排队、DaemonSdkError 归一化
    │   ├── eventStream.ts            # 类型化事件总线、flint://daemon-status 状态机、lagged 检测
    │   ├── types/                    # 纯类型契约（按域拆分，供全层 import type）
    │   │   ├── common.ts
    │   │   ├── chat.ts
    │   │   ├── session.ts
    │   │   ├── workspace.ts
    │   │   ├── config.ts
    │   │   ├── acp.ts
    │   │   ├── git.ts
    │   │   ├── terminal.ts
    │   │   ├── superAgent.ts
    │   │   └── spark.ts
    │   └── domains/                  # 10 个强类型业务域 RPC 客户端（严格单域职责）
    │       ├── config.ts
    │       ├── workspace.ts
    │       ├── sessions.ts
    │       ├── chat.ts
    │       ├── acp.ts
    │       ├── git.ts
    │       ├── terminal.ts
    │       ├── superAgent.ts
    │       ├── sparks.ts
    │       └── system.ts
    │
    ├── ui/                           # [L1 纯 UI 原语层] 零业务 Store / 零 daemon-sdk 依赖
    │   ├── primitives/               # Base UI 语义薄壳（Button, Dialog, Popover, Menu, Select, Tabs, Tooltip, Switch, Input, ScrollArea, Toast）
    │   ├── layout/                   # SplitPane, ResizeHandle, SidebarFrame, ModalShell
    │   ├── feedback/                 # EmptyState, ErrorCard, Skeleton, ConnectionBanner
    │   └── markdown/                 # 纯展示增量 Markdown 渲染器 + 代码块轻高亮 + 懒加载 Mermaid/KaTeX 适配器
    │
    ├── domains/                      # [L2 状态与领域引擎层] ≤10 个 Store + 纯领域逻辑，零 UI 组件依赖
    │   ├── contracts/                # 冻结的公共类型与动作接口（并行施工共享契约）
    │   ├── events/                   # domainEventBus.ts（受控跨域事件，替代 Store 互引）
    │   ├── stores/                   # 严格收口为 9 个领域 Store
    │   │   ├── appShellStore.ts            # L1 窗口/路由/模态/侧栏状态
    │   │   ├── workspaceStore.ts           # L2 工作区/助理/文件树
    │   │   ├── sessionCatalogStore.ts      # L2 会话目录/置顶/归档/活跃态
    │   │   ├── workbenchLayoutStore.ts     # L3 工作台插槽 paneId <-> contentRef
    │   │   ├── chatStreamStore.ts          # L4 规范化消息流（turnsById/itemsById）
    │   │   ├── chatInteractionStore.ts     # L4 权限审批/提问/输入草稿/模型选择
    │   │   ├── settingsConfigStore.ts      # 跨域配置/皮肤/字体/模型目录/ACP/脏草稿守卫
    │   │   ├── engineeringSceneStore.ts    # L4 Git/编辑器缓冲区/终端会话
    │   │   └── orchestrationStore.ts       # L4 Super Agent/Workers/BgJobs/Sparks
    │   └── chat-engine/              # 对话流纯逻辑引擎（彻底拆碎旧 317KB+125KB 巨石）
    │       ├── streamCoordinator.ts        # daemon 事件路由入口
    │       ├── streamFrameScheduler.ts     # 双阈值合帧（4 tokens / 32ms + rAF 固定帧预算）
    │       ├── turnReducer.ts              # 纯函数规范化状态更新
    │       ├── backfillReconciler.ts       # (streamId, cursor) 丢帧/重连增量回放与快照降级
    │       └── newlineNormalizer.ts        # O(1) 边界换行归一化
    │
    ├── scenes/                       # [L3 业务场景层] 各场景独立自治，严禁 scenes 之间横向互引
    │   ├── chat/                     # 核心对话场景（VirtualMessageList, TurnCard, ToolCard, PermissionBanner, Composer, ModelPicker, RewindDrawer）
    │   ├── settings/                 # Kettu 居中模态设置浮层（SettingsModalShell + 独立分页：General/Appearance/Models/ACP/Skills/MCP/Shortcuts/About）
    │   ├── search/                   # 全局命令面板与跨会话/文件搜索浮层（Cmd/Ctrl+K）
    │   ├── editor/                   # 代码文件阅读/编辑与 Diff 场景（内含懒加载 monacoAdapter）
    │   ├── git/                      # Git 变更、分支、提交历史与 Worktree 面板
    │   ├── terminal/                 # 终端面板（内含懒加载 xtermAdapter）
    │   ├── super-agent/              # Super Agent 编排总览、Missions、审批与告警中心
    │   └── sparks/                   # Spark 库、运行时宿主（spark://）与 PiP 控制
    │
    └── shell/                        # [L4 桌面外壳编排层] 组装侧栏、顶栏、工作台插槽与场景懒加载注册表
        ├── DesktopShell.tsx          # 根布局：TitleBar + Sidebar + WorkbenchStage + OverlayHost
        ├── TitleBar.tsx              # 原生窗口拖拽区、macOS/Windows 窗口控制按钮、连接状态指示
        ├── Sidebar/                  # 工作区/助理切换器、固定+常规会话目录、底部设置/搜索入口
        ├── WorkbenchStage.tsx        # L3 槽位渲染器（按 paneId -> contentRef 映射，Wave 2 Easel 演进锚点）
        ├── OverlayHost.tsx           # 统一挂载 SettingsModalOverlay、CommandPalette、ApprovalModal
        └── sceneRegistry.ts          # 所有 scenes/* 的 React.lazy 动态注册表（唯一聚合点）
```

### 2.2 单向依赖拓扑

```mermaid
flowchart TD
    APP["app/ (L5 组装根)"] --> SHELL["shell/ (L4 外壳与场景注册表)"]
    APP --> DOMAINS["domains/ (L2 领域 Store & 流引擎)"]
    APP --> SDK["daemon-sdk/ (L0 强类型传输层)"]
    APP --> TOKENS["tokens/ (L0 令牌与皮肤投影)"]

    SHELL --> SCENES["scenes/* (L3 自治业务场景, 禁止互引)"]
    SHELL --> DOMAINS
    SHELL --> UI["ui/ (L1 纯 UI 原语)"]

    SCENES --> DOMAINS
    SCENES --> UI
    SCENES -. "import type only" .-> SDK

    DOMAINS --> SDK
    UI --> TOKENS
    SHELL --> TOKENS
```

### 2.3 可直接落地的 ESLint 9 Flat Config 围栏规则

`src/web-ui-next/eslint.config.mjs` 从第一天起启用**零历史豁免**的硬棘轮规则（注意 ESLint 9 Flat Config 中后匹配规则会覆盖 `no-restricted-imports`，因此采用共享 `BASE_RESTRICTIONS` 组合）：

```js
// src/web-ui-next/eslint.config.mjs（核心围栏模板）
const FORBIDDEN_TAURI = {
  group: ['@tauri-apps/*'],
  message: 'web-ui-next 仅服务 Electron + flint-daemon，禁止任何 @tauri-apps/* 依赖。',
};

const FORBIDDEN_LEGACY_WEB_UI = {
  group: ['**/web-ui/**', '@openbitfun/ui', '@openbitfun/theme-openbitfun'],
  message: '禁止反向引用旧 src/web-ui 或旧设计系统运行时包。',
};

const FORBIDDEN_HEAVY_STATIC = {
  group: [
    'monaco-editor',
    '@monaco-editor/*',
    '@xterm/*',
    'mermaid',
    'echarts',
    'pdfjs-dist',
    'pdf-lib',
    'katex',
  ],
  message: '重型依赖必须放在对应 lazy adapter 内通过动态 import() 加载，禁止静态导入。',
};

const BASE_PATTERNS = [FORBIDDEN_TAURI, FORBIDDEN_LEGACY_WEB_UI, FORBIDDEN_HEAVY_STATIC];

// 1) 全包语法围栏：阻断动态 import('@tauri-apps/*')、层外直读 __FLINT_DESKTOP_HOST__、裸 SCSS
export const syntaxFenceRules = {
  'no-restricted-syntax': [
    'error',
    {
      selector: "ImportExpression[source.value=/^@tauri-apps\\//]",
      message: '禁止动态导入 @tauri-apps/*。',
    },
    {
      selector: "ImportDeclaration[source.value=/\\.scss$/]",
      message: 'web-ui-next 严禁使用 SCSS，请改用 Tailwind v4 或 CSS tokens。',
    },
    {
      selector: "MemberExpression[property.name='__FLINT_DESKTOP_HOST__']",
      message: '仅 src/daemon-sdk/hostBridge.ts 允许访问 window.__FLINT_DESKTOP_HOST__。',
    },
    {
      selector: "CallExpression[callee.property.name='subscribe'][arguments.length=1]",
      message: '禁止裸 store.subscribe(listener) 订阅全量状态，请使用带 selector 的 subscribeWithSelector。',
    },
  ],
};

// 2) 分层单向依赖围栏表（每层叠加 BASE_PATTERNS）
export const layerImportFences = [
  {
    files: ['src/tokens/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [...BASE_PATTERNS, {
          group: ['@/daemon-sdk/*', '@/ui/*', '@/domains/*', '@/scenes/*', '@/shell/*', '@/app/*'],
          message: 'tokens/ 为 L0 样式层，禁止反向依赖上层模块。',
        }],
      }],
    },
  },
  {
    files: ['src/daemon-sdk/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [...BASE_PATTERNS, {
          group: ['@/ui/*', '@/domains/*', '@/scenes/*', '@/shell/*', '@/app/*', 'react', 'react-dom'],
          message: 'daemon-sdk/ 必须保持框架无关的纯 TS 传输层。',
        }],
      }],
    },
  },
  {
    files: ['src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [...BASE_PATTERNS, {
          group: ['@/daemon-sdk/*', '@/domains/*', '@/scenes/*', '@/shell/*', '@/app/*'],
          message: 'ui/ 为纯展示原语层，禁止依赖业务 Store 或 daemon-sdk。',
        }],
      }],
    },
  },
  {
    files: ['src/domains/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [...BASE_PATTERNS, {
          group: ['@/ui/*', '@/scenes/*', '@/shell/*', '@/app/*', 'react-dom'],
          message: 'domains/ 为领域状态层，禁止反向依赖 ui/scenes/shell。',
        }],
      }],
    },
  },
  {
    files: ['src/scenes/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        patterns: [...BASE_PATTERNS, {
          group: ['@/shell/*', '@/app/*'],
          message: 'scenes/ 禁止反向依赖 shell/ 或 app/。',
        }, {
          group: ['@/daemon-sdk/domains/*', '@/daemon-sdk/rpcClient', '@/daemon-sdk/hostBridge'],
          message: 'scenes/ 应通过 domains/ actions 发起业务调用，禁止绕过状态层直调 RPC（允许 import type from @/daemon-sdk/types/*）。',
        }],
      }],
    },
  },
  // 场景横向隔离：每个 scenes/<name> 禁止 import 其他 scenes/<other>
  // 由 eslint.config.mjs 遍历 SCENE_NAMES 自动生成规则，严禁跨场景耦合
];
```

> **特例白名单（显式且最小）**：
> - `src/daemon-sdk/hostBridge.ts`：唯一豁免 `__FLINT_DESKTOP_HOST__` 访问；
> - `src/scenes/*/adapters/*Lazy*.ts` 与 `src/ui/markdown/adapters/*Lazy*.ts`：豁免对应单个重型依赖的动态 `import()`；
> - `src/domains/stores/**`：禁止 Store 文件之间互相静态 import（跨 Store 同步只能走 `domains/events/domainEventBus.ts` 或 `domains/chat-engine/streamCoordinator.ts`）。

---

## 3. 强类型 `daemon-sdk` 契约

### 3.1 底层物理通道与协议事实（核对实码）

基于 `src/apps/electron/src/{preload.ts,protocol.ts,daemonClient.ts,main.ts}` 与 `src/crates/flint/daemon-rpc/src/lib.rs`：

1. **沙箱桥接面**：`preload.ts` 通过 `contextBridge.exposeInMainWorld('__FLINT_DESKTOP_HOST__', ...)` 暴露 `host: 'electron'`、`protocolVersion: 1`，包含 8 组原生能力：
   - `transport.{invoke, listen, emit, emitTo}`（经 IPC `flint:transport:invoke` 返回 `{ ok: true, value } | { ok: false, error, code?, data? }`，避免 Electron 默认异常栈噪声）；
   - `window.*`（窗口标签 `label`、尺寸/位置/最大化/全屏/拖拽/多窗 `openAuxiliaryWindow` / `snapWindowToCorner`、文件拖拽路径解析 `webUtils.getPathForFile`）；
   - `dialog.*` / `fs.*` / `path.*` / `opener.*` / `clipboard.*` / `log.*`。
2. **双段路由**：Electron `main.ts` 的 `tryHandleNativeHostCommand` 优先拦截 **21 条原生壳命令**（窗口显隐、最小化托盘、关闭行为、全屏、防休眠、DevTools、资源管理器定位、剪贴板图片、Spark PiP 窗控制），其余全部通过 NDJSON JSON-RPC 2.0 over stdio 转发到 Rust `flint-daemon --stdio`（单行上限 **64 MiB**，事件广播通道容量 **4096**）。
3. **命令规模**：`flint-daemon` 当前通过 `register_all_commands_with_roots` 注册了 19 个业务模块（实盘直接 `router.register` **698 条唯一命令** + 别名命令，囊括 391+ 核心高频业务命令与全量桌面能力）。
4. **参数惯例**：Rust 侧通过 `unwrap_request(&params)` 同时兼容 `{ request: { ... } }` 与扁平对象，但部分历史命令（如 `get_config`、`html_preview_read_resource`、`flint_spark_get`）要求或优先读取 `{ request: { ... } }`。`daemon-sdk` 内部统一按实码协议封装，对外只暴露干净的 TypeScript 函数签名，业务层不再接触裸命令字符串。

### 3.2 10 个强类型业务域 SDK 分域清单

| SDK 域 | 对应 Rust `daemon-rpc` 模块 | 核心 RPC 方法（实码核对） | 关联 Host 事件通道 |
|---|---|---|---|
| **`config`** | `config.rs`, `i18n.rs` + 本地皮肤文件 | `get_config`, `get_configs`, `set_config`, `get_all_config`, `reset_config`, `reload_config`, `i18n_get_current_language`, `i18n_set_config` | `config://changed` |
| **`workspace`** | `workspace.rs`, `filesystem.rs`, `infra_ext.rs` | `initialize_workspace_startup_state`, `get_opened_workspaces`, `get_recent_workspaces`, `open_workspace`, `close_workspace`, `set_active_workspace`, `create_assistant_workspace`, `get_assistant_workspaces`, `delete_assistant_workspace`, `update_workspace_info`, `get_directory_children_paginated`, `read_file_content`, `write_file_content`, `create_file`, `create_directory`, `delete_file`, `rename_file` | `workspace-identity-changed`, `workspace://persona-reset`, `file-search://progress`, `file-search://complete`, `file-search://error` |
| **`sessions`** | `sessions.rs`, `chat_ai.rs` | `create_session`, `list_sessions`, `list_persisted_sessions`, `list_persisted_sessions_page`, `load_persisted_session_metadata`, `restore_session_with_turns`, `restore_session_view`, `load_session_turns`, `load_session_turn_window`, `load_session_event_backfill`, `delete_session`, `update_session_title`, `generate_session_title`, `fork_session`, `archive_session`, `unarchive_session`, `list_archived_sessions`, `search_session_content`, `get_session_lineage`, `get_session_usage_report` | `agentic://session-created`, `agentic://session-deleted`, `agentic://session-state-changed`, `agentic://session-history-changed`, `agentic://session-context-reloaded`, `session_title_generated` |
| **`chat`** | `kernel.rs`, `chat_ai.rs`, `checkpoint_bridge.rs`, `ai_tools.rs` | `start_dialog_turn`, `cancel_dialog_turn`, `interrupt_dialog_turn`, `steer_dialog_turn`, `flint_turn_enqueue_or_steer`, `flint_turn_queue_list`, `manage_dialog_queue`, `compact_session`, `confirm_tool_execution`, `reject_tool_execution`, `respond_permission_batch`, `start_user_question_interaction`, `get_turn_checkpoints`, `create_turn_checkpoint`, `rewind_session_to_turn`, `truncate_turn_checkpoints`, `get_model_configs`, `get_ai_model_catalog`, `get_model_pools`, `save_model_pool`, `update_session_model_selection`, `update_session_mode`, `update_active_turn_permission_mode`, `flint_kernel_*` | `agentic://dialog-turn-{started,completed,cancelled,failed,interrupted,recovered}`, `agentic://model-round-{started,completed,attempt-superseded}`, `agentic://text-chunk`, `agentic://thinking-chunk`, `agentic://tool-event`, `agentic://tool-confirmation-required`, `agentic://user-question-required`, `agentic://token-usage-updated`, `agentic://dialog-queue-updated`, `agentic://prompt-suggestion`, `flint://turn-queue-updated`, `flint://kernel-permission-requested`, `flint://kernel-user-question`, `model_pool://*`, `ai://model-catalog-updated` |
| **`acp`** | `acp_bridge.rs` | `flint_agy_auth_{status,list_accounts,sign_in,switch_account,remove_account,set_api_key,usage}`, `initialize_acp_clients`, `get_acp_client_models`, `probe_acp_client_requirements`, `start_acp_client`, `stop_acp_client`, `save_acp_json_config`, `create_acp_flow_session`, `start_acp_dialog_turn`, `cancel_acp_dialog_turn`, `steer_acp_dialog_turn`, `get_acp_session_options`, `set_acp_session_model`, `set_acp_session_config_option`, `submit_acp_permission_response`, `delete_acp_flow_session` | `acp://client-status-changed`, `acp://config-changed`, `acp://requirements-changed`, `agentic://acp-{session-update,context-usage-updated,available-commands-updated,plan-updated,session-options-changed,permission-resolved}` |
| **`git`** | `git.rs` | `git_is_repository`, `git_get_repository_basic`, `git_get_status`, `git_get_branches`, `git_get_enhanced_branches`, `git_get_commits`, `git_get_diff`, `git_get_changed_files`, `git_add_files`, `git_commit`, `git_push`, `git_pull`, `git_checkout_branch`, `git_create_branch`, `git_delete_branch`, `git_reset_files`, `git_get_file_content`, `git_get_graph`, `git_list_worktrees`, `git_add_worktree`, `git_remove_worktree` | `worktree://changed`, `diff://saved` |
| **`terminal`** | `terminal.rs` | `terminal_get_shells`, `terminal_create`, `terminal_get`, `terminal_list`, `terminal_write`, `terminal_resize`, `terminal_close`, `terminal_kill`, `terminal_interrupt`, `terminal_send_command`, `terminal_has_shell_integration`, `terminal_get_history`, `terminal_clear` | 终端输出与退出事件（经 `host/event` 推送） |
| **`superAgent`** | `flint_native.rs`, `mcp_orchestration.rs`, `extensions.rs` | `flint_super_agent_{overview,get_chief_config,update_chief_config,list_missions,list_workers,list_approvals,list_profiles,dispatch_mission,cancel_mission,reinforce_squad,resolve_approvals,run_patrol,dismiss_alert,chief_search,upsert_workflow_draft,launch_workflow_draft}`, `flint_worker_*`, `flint_item_*`, `flint_bg_job_*`, `memory_workbench_*`, `flint_automations_*`, `list_cron_jobs`, `get_skill_configs`, `flint_mcp_*` | `flint://super-agent-updated`, `flint://chief-alert`, `flint://worker-updated`, `flint://item-updated`, `flint://bg-job-updated`, `flint://automations-changed`, `cron://jobs-changed`, `memory://updated`, `extensions://*`, `mcp://*` |
| **`sparks`** | `remote_spark_voice.rs`, `flint_native.rs` + Electron `main.ts` | `flint_spark_list`, `flint_spark_get`, `flint_spark_worker`, `flint_spark_surface_mark_ready`, `flint_spark_surface_report_result`, `flint_spark_pip_open`, `flint_spark_pip_snap`, `flint_spark_pip_close`（配 `spark://<id>.localhost/` & `flint-preview://<sessionId>/` 协议） | `flint://sparks-changed`, `spark://ai-stream`, `flint://spark-pip-changed`, `spark-pip-closed`, `desktop-card://changed` |
| **`system`** | `lib.rs`, `system.rs` + Electron Host 原生命令 & `preload.ts` | `daemon_ping`, `get_app_version`, `get_system_info`, `get_runtime_capabilities`, `get_app_state`, `check_path_exists`, `check_command_exists`, `reveal_in_explorer`, `get_clipboard_image`, `write_clipboard_image`, `startup_window_control`, `toggle_main_window_fullscreen`, `get_main_window_state`, `set_tray_unread_count`, `initialize_tray_after_startup`, `debug_open_devtools`, `restart_app`, `quit_app` + `host.{window,dialog,fs,path,opener,clipboard,log}` | `flint://daemon-ready`, `flint://daemon-status`, `flint://daemon-shutdown`, `flint://event-stream-lagged`, `openbitfun_main_window_close_requested`, `app://status-changed`, `app-update://progress` |

### 3.3 传输可靠性四大契约

1. **分级请求超时与取消（`rpcClient.ts`）**：
   - `fast`（`5_000ms`）：`daemon_ping`, `get_config`, `get_main_window_state`, `check_path_exists`；
   - `standard`（`15_000ms`，默认）：会话列表、目录分页、配置保存、Git 状态；
   - `heavy`（`60_000ms`）：`test_ai_connection`, `git_push`/`git_pull`, `rewind_session_to_turn`, `compact_session`；
   - `long`（`120_000ms`，对齐 `daemonClient.ts` 默认上限）：流式回合触发与长耗时工具桥接；
   - 所有只读查询支持传入 `AbortSignal`：界面快速切会话时，立即放弃过时响应写入，防止旧会话响应晚到覆盖新会话状态（彻底消除竞态脏写）。
2. **断线重连状态机（`eventStream.ts`）**：
   - 订阅主进程广播的 `flint://daemon-status`（状态值：`stopped | starting | ready | disconnected | recovering`）与 `flint://daemon-ready`（携带 `protocolVersion`、`pid`、`commands[]`）。
   - 主进程 `FlintDaemonClient` 已内置 5 次指数退避重启（`500ms → 1s → 2s → 4s → 8s`）。渲染层 SDK 响应规则：
     - `starting / recovering` 期间：幂等读请求进入有界等待队列（上限 32 条、等待 ≤10s），收到 `ready` 后自动重发；非幂等写请求（发消息、删会话、Git commit）立即返回 `DaemonSdkError('DISCONNECTED')`，严禁盲目重试造成重复发送。
     - `disconnected` 状态：通过 `appShellStore` 在顶栏展示非阻塞重连提示条，提供一键重试与日志入口。
3. **事件流回放与丢帧补偿（对齐实码 `load_session_event_backfill`）**：
   - 每个已挂载会话在 `chatStreamStore` 中记录单调水位 `(streamId, cursor)`。
   - 当收到以下任一信号时触发 `backfillReconciler.reconcile(sessionId)`：
     1. 收到 `flint://event-stream-lagged`（Rust `broadcast(4096)` 溢出或单帧超 64 MiB 被丢弃）；
     2. 守护进程经历 `recovering -> ready` 重连；
     3. 窗口从长时间后台休眠恢复焦点且存在进行中的 Turn。
   - 调用 `sessions.loadEventBackfill({ sessionId, streamId, cursor })`：
     - 若返回 `{ kind: 'delta', streamId, cursor, events, interactionSnapshot }`：按序增量回放 `events`、更新水位，并原子同步 `interactionSnapshot`（待审批权限与提问）；
     - 若返回 `{ kind: 'snapshotRequired' }`：直接调用 `sessions.restoreView(sessionId)` 全量重建该会话视图，保证最终一致性。
4. **错误归一化（`DaemonSdkError`）**：
   - 统一将 Electron `reconstructInvokeError`、超时、断线、Abort 与校验失败归一化为：
     ```ts
     export type DaemonErrorKind =
       | 'RPC_ERROR'
       | 'METHOD_NOT_FOUND'   // JSON-RPC -32601
       | 'TIMEOUT'
       | 'DISCONNECTED'
       | 'ABORTED'
       | 'OVERSIZED_FRAME'
       | 'VALIDATION_ERROR';

     export class DaemonSdkError extends Error {
       readonly kind: DaemonErrorKind;
       readonly command: string;
       readonly code?: number | string;
       readonly data?: unknown;
       readonly quiet: boolean; // 如 get_config skipRetryOnNotFound / Config path not found
     }
     ```
   - `quiet: true` 的预期缺省错误不触发全局错误 Toast，也不向主进程 `log.error` 刷屏。

---

## 4. 四层状态模型与 Store 收敛清单

### 4.1 Arc 四层状态严格隔离与三层 ID 分离

```mermaid
flowchart LR
    L1["L1 窗口与路由层<br/>appShellStore<br/>window / activeScene / overlays / navHistory"]
    L2["L2 侧栏目录与工作区层<br/>workspaceStore + sessionCatalogStore<br/>workspaces / pinned+unpinned catalog"]
    L3["L3 工作台插槽层<br/>workbenchLayoutStore<br/>paneId -> contentRef (几何与绑定分离)"]
    L4["L4 内容本体层<br/>chatStream / chatInteraction / engineering / orchestration<br/>resourceId / turnId / itemId 规范化实体"]

    L1 -->|"路由与激活意图"| L3
    L2 -->|"选中目录项(点开≠摊开)"| L1
    L3 -->|"按 contentRef 解析"| L4
```

#### 核心铁律
1. **「点开 ≠ 摊开」**：在 L2 侧栏点击任意会话、文件或工具卡片，只更新目标路由/主槽位绑定，绝不隐式把所有打开过的对象摊开成拥挤顶栏 Tab，也不自动弹出右侧辅助栏（辅助栏默认折叠，且按 `(workspaceId, sessionId)` 独立记忆 `chat-only | split | content-only`）。
2. **三层 ID 严格分离**：
   - **`paneId`**（L3 物理槽位 ID）：如 `'primary'`、`'secondary'`（Wave 2 可扩展为树节点 `'slot-uuid'`）。管宽高、分屏比例、停靠方向；
   - **`contentRef`**（L3 逻辑内容指针）：不可变值对象，如 `{ kind: 'session', sessionId }`、`{ kind: 'file', workspaceId, path }`、`{ kind: 'diff', workspaceId, path, staged }`、`{ kind: 'terminal', terminalId }`、`{ kind: 'spark', sparkId }`；
   - **`resourceId`**（L4 内容本体句柄）：对应单一权威数据实体（如文件的内存编辑缓冲区、会话的 `turnsById`）。同一文件同时出现在两个槽位（或 Wave 2 Easel 卡片）时，共享同一 `resourceId`，避免脏数据分裂。
3. **Wave 2 Arc Easel 演进预留（Wave 1 零过度设计）**：
   - `workbenchLayoutStore` 的数据结构采用 `panesById: Record<PaneId, PaneSlot>` + `layoutTree: LayoutNode`（Wave 1 仅使用 `single | split-2` 两种节点变体，Wave 2 无痛扩展 `easel-grid` / 任意嵌套 `split` 而无需重写 L2 或 L4）；
   - `appShellStore` 预留 `activeSpaceId` 字段（Wave 1 恒为当前工作区 ID，Wave 2 接入多 Space 切换）。

### 4.2 领域 Store 收敛清单（严格 9 个，≤10 上限）

| # | Store 文件 | 所属层 | 精确职责与数据结构边界 |
|---|---|---|---|
| **1** | `appShellStore.ts` | **L1** | 窗口状态（`focused`, `maximized`, `fullscreen`, `platform`）、守护进程连接态（`daemonState`）、侧栏显隐与宽度、顶层路由（当前工作区与主场景）、**Kettu 居中设置浮层**（`settingsOpen`, `activeSettingsTab`）、全局搜索/命令面板显隐、轻提示 Toast 队列。 |
| **2** | `workspaceStore.ts` | **L2** | 已打开工作区表 `workspacesById`、最近工作区列表、助理工作区列表、当前 `activeWorkspaceId`、按工作区缓存的文件树目录展开节点与懒加载子项。 |
| **3** | `sessionCatalogStore.ts` | **L2** | 按工作区分桶的会话元数据 `sessionsById`、目录顺序（`pinnedIds` / `unpinnedIds` / `archivedIds`）、分页游标、每会话实时活动摘要（`idle | streaming | waiting_approval | error`、未读计数）。 |
| **4** | `workbenchLayoutStore.ts` | **L3** | 物理槽位 `panesById`、`activePaneId`、`paneId -> contentRef` 映射、每会话记忆的 `paneMode`（`chat-only | split | content-only`）、辅助栏宽度与停靠边（设备本地持久化）。 |
| **5** | `chatStreamStore.ts` | **L4** | 规范化对话流实体：`sessionStreams[sessionId]`（`turnIds[]`, `streamId`, `cursor`, `phase`, `usage`, `queue[]`, `checkpoints[]`）、`turnsById[turnId]`、`roundsById[roundId]`、`itemsById[itemId]`。**禁止塞入未合并的高频 chunk 缓冲与草稿文本**。 |
| **6** | `chatInteractionStore.ts` | **L4** | 每会话输入草稿（文本、附件、文件引用 `@`、输入历史、当前模型/推理档位/权限模式覆盖）、全局待处理工具权限队列 `pendingPermissionsById`、待回答提问 `pendingQuestionsById`。 |
| **7** | `settingsConfigStore.ts` | **跨域配置** | Daemon 配置镜像、20-Role 皮肤选型与本地自定义皮肤列表、字体偏好、i18n 语言、AI 模型配置/目录/模型池、ACP 客户端与 Antigravity 账号状态、设置页未保存脏草稿守卫（替代旧 `settingsDraftRegistry`）。 |
| **8** | `engineeringSceneStore.ts` | **L4** | 按需激活的工程数据：代码文件编辑缓冲区 `fileBuffersByResourceId`（内容、脏标记、游标/跳转意图）、Git 仓库摘要/变更文件/分支/Worktree 状态、终端 PTY 会话列表与活跃终端 ID。 |
| **9** | `orchestrationStore.ts` | **L4** | Super Agent 总览（Missions / Workers / Unified Approvals / Chief Alerts / Timeline）、后台任务 `bgJobsById`、Spark 列表与 PiP 状态、Skills/MCP/Cron 元数据缓存。 |

### 4.3 旧 55 个 Store 映射与退役表（基于实码全量审计）

| 旧 `src/web-ui/src/` Store（实盘 55 个） | 去向（9 新 Store / 局部状态 / 退役） | 处置说明 |
|---|---|---|
| `FlowChatStore.ts` (317KB), `modernFlowChatStore.ts` (27KB), `runtimeStatusStore.ts` | → **`chatStreamStore`** + `domains/chat-engine/*` | 彻底拆分，数据结构全面规范化为 `turnsById / itemsById`。 |
| `useCheckpointStore.ts` | → **`chatStreamStore`** | Checkpoints 归属会话回合元数据，不再另立 Store。 |
| `sessionActivityStore.ts`, `sessionMutationStore.ts` | → **`sessionCatalogStore`** | 会话状态摘要与目录变更合流。 |
| `chatInputStateStore.ts`, `sessionComposerStore.ts`, `draftPersistenceStore.ts`, `inputHistoryStore.ts`, `messageEditStore.ts`, `promptSuggestionStore.ts`, `askUserQuestionDraftStore.ts`, `liveSessionInteractionStore.ts`, `commandBarInstanceStore.ts` | → **`chatInteractionStore`** | 9 个碎片输入/交互 Store 收敛为单一按 `sessionId` 索引的交互态 Store。 |
| `sceneStore.ts` (58KB), `navSceneStore.ts`, `settingsStore.ts`, `NotificationStore.ts`, `globalSearchStore.ts`, `ContextMenuStore.ts` | → **`appShellStore`**（ContextMenu 改由 Base UI Menu 局部状态管理） | 路由、设置模态、全局搜索、通知收口到 L1；右键菜单不再全局化。 |
| `workbenchPaneLayoutStore.ts`, `sessionPaneLayoutStore.ts`, `workbenchSnapStore.ts`, `canvasStore.ts` (63KB) | → **`workbenchLayoutStore`** | 统一收口到 L3 `paneId <-> contentRef`；旧 `canvasStore` 冗余逻辑退役。 |
| `contentResourceStore.ts`, `gitSceneStore.ts`, `terminalSceneStore.ts`, `worktreeSwitcherStore.ts`, `contextStore.ts` | → **`engineeringSceneStore`** | 编辑器缓冲区、Git、Worktree、终端收口为按需激活的工程 Store。 |
| `ModelCatalogStore.ts`, `fontPreferenceStore.ts`, `i18nStore.ts`, `flowChatWidthStore.ts`, `useAntigravityAuthStore.ts` | → **`settingsConfigStore`** | 所有用户配置、外观/字体/i18n、模型目录、ACP 账号统一收口。 |
| `useSuperAgentStore.ts`, `useOrchestrationStore.ts` (31KB), `dispatchJobStore.ts` (37KB), `backgroundCommandActivityStore.ts`, `backgroundSubagentActivityStore.ts`, `cronJobCountsStore.ts`, `agentsStore.ts`, `skillsSceneStore.ts`, `skillGroupsStore.ts`, `skillPresentationStore.ts`, `miniAppStore.ts`, `miniAppNavigationStore.ts`, `sparkSurfaceStore.ts`, `sparkLibraryPrefsStore.ts` | → **`orchestrationStore`**（纯视图筛选/折叠态下沉为组件 `useState`） | 编排、后台任务、Spark、Skills/Agents 元数据收敛；14 个碎片 Store 归并为一个懒拉取 Store。 |
| `assistantProfileStore.ts`, `myAgentStore.ts`, `nurseryStore.ts` | → **`workspaceStore`** / 局部状态 | 助理身份档案归工作区目录管理，养成/预览页局部 UI 态不入全局 Store。 |
| `deepReviewActionBarStore.ts` (32KB), `prismUsageStore.ts`, `CommandHistoryStore.ts` | → **退役 / 场景局部状态** | 特定功能内部状态随场景挂载/卸载，严禁污染全局状态树。 |

### 4.4 Selector 与订阅纪律

- **铁律 1（窄 Selector）**：组件永远只订阅标量或稳定引用，禁止 `const state = useChatStreamStore()`；多字段订阅必须配合 `useShallow`。
- **铁律 2（禁裸 `subscribe`）**：所有 Zustand Store 必须使用 `subscribeWithSelector` 中间件，禁止单参数全量订阅；ESLint 规则直接报错阻断。
- **铁律 3（单向动作入口）**：UI/Scene 组件只调用 Store 暴露的命名 action 或 `domains/` 领域用例，禁止在组件内拼装 `setState`。

### 4.5 对话流规范化与双阈值固定帧预算设计

为彻底消灭旧 `FlowChatStore.ts`（8,416 行）的整树拷贝、卡顿与 O(n²) 换行扫描问题，新对话流采用**「规范化实体 + 非响应式流缓冲 + 双阈值合帧提交」**三段式管线：

```mermaid
flowchart LR
    EVT["flint-daemon host/event<br/>text-chunk / thinking-chunk / tool-event"]
    BUF["StreamBufferPool<br/>(非响应式可变 Map, O(1) 边界换行拼接)"]
    SCHED["StreamFrameScheduler<br/>双阈值: 4 tokens OR 32ms + rAF 1帧1次"]
    RED["turnReducer (纯函数)<br/>仅更新受影响 itemsById[itemId]"]
    VIEW["VirtualMessageList<br/>仅命中该 itemId 的叶片 Memo 重渲染"]

    EVT --> BUF --> SCHED --> RED --> VIEW
```

1. **三层规范化主键**：
   - `turnId`：一次用户输入到模型终态的稳定标识（含乐观提交临时 key 到服务端 `turnId` 的一次原子认领）；
   - `roundId`：单回合内模型推理轮次（带 `attemptId` 防止重试覆盖）；
   - `itemId`：最小可渲染单元（`user_text | assistant_text | thinking | tool_call | permission_card | error_card`）。
2. **双阈值固定帧预算（吸收 Arc Round 6 实码经验）**：
   - 文本/思考流默认策略：`streamAfterEveryNTokens = 4`、`streamMaxBatchDelayMs = 32`；任一阈值命中后只调度**最多一次 `requestAnimationFrame`** 批量 flush；
   - 工具流按 `(sessionId, roundId, attemptId, toolCallId)` 合并键进行 `replace` 合并（默认 `maxLatencyMs = 100ms`），终态事件（`tool_completed`、`dialog-turn-completed/cancelled/failed`）立即同步 `flushNow()`；
   - 换行规整沿用 `NEWLINE_JOIN_OVERLAP_CHARS = 2` 边界拼接算法，单 chunk 复杂度严格 **O(chunk.length)**。
3. **虚拟滚动防跳动策略**：
   - 列表项只按 `itemId` 订阅自身切片；开启 `suppressOffsetChangeForSelectionChange` 与底部贴底锁（用户上滚阅读历史时立即解除自动追底，展示「回到底部」胶囊）。

---

## 5. 并行施工目录互斥契约（多 Agent / 多人零冲突施工）

为确保 Phase 0B 至 Phase 3 期间可由多条施工线（例如我与助理 8）**零合并冲突并行开发**，严格划死以下目录写入边界与接口冻结规则：

### 5.1 施工线与独占写入目录表

| 施工线 | 阶段 | 独占写入目录（Exclusive Write Scope） | 只读依赖（严禁修改） |
|---|---|---|---|
| **Track A：底座与 SDK** | **Phase 0B** | `src/web-ui-next/{package.json,tsconfig.json,vite.config.ts,eslint.config.mjs,index.html}`、`src/web-ui-next/src/{main.tsx,app/**,tokens/**,daemon-sdk/**,ui/primitives/**,ui/layout/**,ui/feedback/**,domains/contracts/**,domains/events/**}`、`src/apps/electron/src/{windows.ts,main.ts}`（仅双轨开关补丁）、`pnpm-workspace.yaml` | 现有 `src/crates/flint/daemon-rpc/**`（只读契约） |
| **Track B：Shell / Settings / Search** | **Phase 1** | `src/web-ui-next/src/shell/**`、`src/web-ui-next/src/scenes/settings/**`、`src/web-ui-next/src/scenes/search/**`、`src/web-ui-next/src/domains/stores/{appShellStore.ts,workspaceStore.ts,sessionCatalogStore.ts,workbenchLayoutStore.ts,settingsConfigStore.ts}` | Track A 冻结的 `tokens/`、`daemon-sdk/`、`ui/`、`domains/contracts/` |
| **Track C：Chat 对话核心** | **Phase 2** | `src/web-ui-next/src/scenes/chat/**`、`src/web-ui-next/src/ui/markdown/**`、`src/web-ui-next/src/domains/stores/{chatStreamStore.ts,chatInteractionStore.ts}`、`src/web-ui-next/src/domains/chat-engine/**` | Track A 冻结契约 + Track B 的只读 `appShellStore`/`workspaceStore`/`sessionCatalogStore` 公共 selector |
| **Track D：工程场景与编排** | **Phase 3** | `src/web-ui-next/src/scenes/{editor,git,terminal,super-agent,sparks}/**`、`src/web-ui-next/src/domains/stores/{engineeringSceneStore.ts,orchestrationStore.ts}` | Track A/B 冻结契约与 `workbenchLayoutStore` 槽位注册接口 |

### 5.2 公共接口变更与合流规则

1. **Contract-First 冻结门**：Phase 0B 结束时必须冻结并合入 `daemon-sdk/types/*`、`domains/contracts/*`、`ui/primitives/*`、`shell/sceneRegistry.ts` 的类型签名；之后 Track B / C / D 即可完全并行开工。
2. **共享文件零并行写**：Track B/C/D 严禁在各自功能分支中顺手修改 `daemon-sdk/`、`tokens/` 或 `package.json`；若确需新增 RPC 方法或依赖，必须通过短平快的独立 Contract 提交合入主干，再由各线 rebase 消费。
3. **场景注册零冲突**：`shell/sceneRegistry.ts` 仅做声明式表驱动映射（每个 scene 导出固定的 `SceneModuleEntry`），Track C/D 仅在合入收尾时注册单行条目。
4. **旧代码零污染**：Phase 0B–Phase 3 全程严禁改动 `src/web-ui/**` 与 `src/apps/desktop/**` 业务逻辑，保证旧轨回退永远 100% 安全。

---

## 6. Electron 双轨开关设计与分阶段验收标准

### 6.1 `FLINT_UI_NEXT` 双轨切流机制（严防旧 `frontend-workbench` 缓存劫持）

#### 现役代码中的真实陷阱（实码定位）
检查 `src/apps/electron/src/main.ts:2223` 与 `src/apps/electron/src/windows.ts:486-490` 可见当前加载优先级为：

```ts
// 现状（windows.ts:486-490）
const workbenchIndex =
  !options?.distIndexPath && options?.allowWorkbenchRevision
    ? resolveActiveWorkbenchIndexPath(options.env)
    : null;
const distIndex = options?.distIndexPath ?? workbenchIndex ?? resolveRendererDistIndexPath();
```

如果本地用户数据目录 `%APPDATA%\flint\data\frontend-workbench\state.json` 中存在历史自定义 `activeRevision`，即使打包或切到新前端，旧 `frontend-workbench` 修订包仍会抢先劫持 `flint://app/index.html`！

#### 新轨解析与切流契约（Phase 0B 落地到 `src/apps/electron`）

1. **轨道判定函数 `resolveUiTrack(env, argv, dataDir)`**（优先级从高到低）：
   1. 显式 CLI 参数：`--ui-next` → `'next'`，`--ui-legacy` → `'legacy'`；
   2. 环境变量：`FLINT_UI_NEXT=1` → `'next'`，`FLINT_UI_NEXT=0` → `'legacy'`；
   3. 本地偏好文件（供设置内一键切换）：`<FLINT_DATA_DIR>/config/ui-track.json`（`{ "track": "next" | "legacy" }`）；
   4. 默认值：Wave 1–3 期间默认为 `'legacy'`；Phase 4 达标后切为 `'next'`（保留 `'legacy'` 应急回退）。
2. **强制绕过旧 `frontend-workbench` 缓存**：
   - 当 `uiTrack === 'next'` 时，`registerFlintAppProtocolHandler` **强制传入 `allowWorkbenchRevision: false` 与 `uiTrack: 'next'`**；`handleFlintAppProtocolRequest` 绝不调用 `resolveActiveWorkbenchIndexPath()`，彻底杜绝旧热更新修订包劫持。
3. **开发态与打包态路径解析（双轨端口与产物完全隔离）**：
   - **开发态**：
     - `'next'` 轨优先读取 `FLINT_UI_NEXT_URL`（默认 `http://localhost:1423`，与旧 `web-ui` 的 `1422` 端口错开，支持同时启动双轨对比）；
     - 同步更新 `windows.ts` 中 `buildFrameAncestors()` 与 `isInternalWindowUrl()` 白名单，纳入 `http://localhost:1423` / `http://127.0.0.1:1423`；
   - **本地构建 / 打包态**：
     - `'next'` 轨查找顺序：`resources/web-ui-next/dist/index.html` → `<repo>/src/web-ui-next/dist/index.html`；
     - `'legacy'` 轨保持原有 `resources/web-ui/dist/index.html` 路径不变；
     - `electron-builder.yml` 增加可选 `extraResources` 条目将 `src/web-ui-next/dist` 打包至 `resources/web-ui-next/dist`，与旧包并存互不覆盖；
   - **零重复成本**：双轨 100% 共享同一套 `preload.ts`、`daemonClient.ts`、`flint-daemon.exe`、`spark://` 与 `flint-preview://` 协议以及 `%APPDATA%/flint` 数据目录。
4. **Windows 本地一键调试与切流方式**：
   - 根 `package.json` 增设快捷脚本（Phase 0B 落盘）：
     - `pnpm dev:web-next`：启动 `src/web-ui-next` Vite（端口 `1423`）；
     - `pnpm electron:dev:next`（PowerShell 兼容 `cross-env FLINT_UI_NEXT=1 FLINT_UI_NEXT_URL=http://localhost:1423 ...`）：热重载直连新前端 + 真实 `flint-daemon.exe`；
     - `pnpm electron:smoke:next`：对新轨执行 Electron 实进程冒烟探针（验证 `__FLINT_DESKTOP_HOST__`、`daemon_ping`、0 pageError / 0 consoleError）。

### 6.2 分阶段可量化验收门槛

| 阶段 | 里程碑目标 | 功能验收项 | 量化与工程门禁 |
|---|---|---|---|
| **Phase 0B** | **工程底座 + SDK + 双轨就绪** | `src/web-ui-next` 脚手架、Tailwind v4 + 20-Role 皮肤投影、CJK 字体锁重、`daemon-sdk` 10 域骨架 + 断线重连/回放器、Base UI 原语集、`FLINT_UI_NEXT=1` 切流（绕过 workbench 缓存） | `tsc --noEmit` 0 错；ESLint 围栏 0 违例（含零 `@tauri-apps`、零 SCSS 负向单测）；`pnpm electron:smoke:next` 全绿；初始主 chunk gzip **≤180 KB** |
| **Phase 1** | **外壳 + Kettu 设置浮层 + 全局搜索** | 完整桌面外壳（TitleBar + 侧栏工作区/助理/会话目录 + L3 槽位舞台）、Kettu 居中模态设置浮层（外观/20-Role 皮肤切换/字体/语言/模型配置/ACP 账号）、`Cmd/Ctrl+K` 全局搜索、主题冷启动零闪烁 | 启动到首屏可交互 **<600ms**；设置浮层开关动画 60fps、Esc/IME/嵌套浮层守卫单测 100% 通过；`audit:colors` + `audit:contrast` 全绿；单文件 **≤400 行** |
| **Phase 2A** | **Chat 对话流核心闭环** | 完整会话 CRUD/置顶/归档/搜索、流式文本+思考+工具调用卡片、权限审批/用户提问交互、输入框草稿/附件/模型与模式切换、Turn 队列/打断/Steer、ACP 会话直通 | 双阈值流式提交稳定 60fps（单帧 JS commit **<8ms**）；`load_session_event_backfill` 断线/丢帧单测与实进程 E2E 通过 |
| **Phase 2B** | **MVP 狗粮自用里程碑** | Turn Checkpoint 与 Scoped Rewind 回滚、虚拟长会话列表（500+ items 流畅滚动与贴底锁）、`shiki/core` JS 引擎代码气泡高亮 + 懒加载 Mermaid/KaTeX、**零 Monaco 右侧只读轻文件/Unified Diff 预览槽位**（仅限点击聊天文件链接或工具 Diff 卡片只读查看，不碰文件树/多标签编辑/Git 暂存）、Electron↔`flint-daemon.exe` 真实日常对话全流程 | 500 条消息会话滚动 **≥55fps**；单会话切换耗时 **<100ms**；Electron 实进程 E2E 零 consoleError / 零 pageError；维护者可切 `FLINT_UI_NEXT=1` 日常自用 |
| **Phase 3** | **工程场景与高级编排** | 懒加载 Monaco 文件预览/编辑与 Diff 槽位、Git 变更/分支/Worktree 面板、懒加载 xterm 终端槽位、Super Agent 编排总览与审批中心、Spark 列表与 PiP 联动 | 重依赖 **100% 脱离主 chunk**（未打开编辑器/终端时 0 字节加载 Monaco/xterm）；L3 槽位严格遵守「点开≠摊开」 |
| **Phase 4** | **默认切流与旧包退役** | 连续两周狗粮零 P0/P1 回归后，Electron 默认轨道切为 `'next'`（保留 `--ui-legacy` 应急回退一个版本周期），随后归档/移除旧 `src/web-ui` 的 Electron 打包资源（Tauri 壳按需独立维护或退役） | 打包体积显著下降（剔除旧重复依赖与双份 dist）；发布脱敏复扫 + 完整 E2E 门禁通过 |

---

## 7. 已拍板的架构边界定案（2026-12-09 最终拍板）

以下三项边界决策已由项目维护者正式拍板并冻结为 Phase 0B–Phase 3 不可违背的硬性约束：

1. **消息代码块高亮（已拍板：`shiki/core` + JS 引擎 + CSS Variables）**：
   - 锁定使用 **`shiki/core` + `createJavaScriptRegexEngine`**（**严禁引入 ~600KB Oniguruma WASM**）；
   - 配色采用 **CSS Variables 主题**直接对接 20-Role（21 键）皮肤体系，无需维护多套静态 TextMate 主题副本；
   - 仅按需动态加载 **~15 种常用语言 grammar**，严禁静态全量打包 `shiki`；
   - **流式防抖规则**：流式输出中**未闭合代码块严禁逐 token 执行语法高亮**，仅在代码块闭合或节流稳态后再异步高亮。
2. **Phase 2B（狗粮自用 MVP）边界（已拍板：自带零 Monaco 只读轻预览槽位）**：
   - Phase 2B **包含右侧只读轻文件 / Unified Diff 预览槽位**（零 Monaco），仅限点击聊天里的文件链接或工具 Diff 卡片进行只读查看；
   - **严禁越界**：Phase 2B 绝不碰文件树、多标签编辑、Git 暂存与 Monaco；完整代码编辑与 Monaco 懒加载统一留在 Phase 3。
3. **pnpm workspace 与 React 19 严格隔离（已拍板：纳入根 workspace + 零旧 React 18 依赖）**：
   - 将 `src/web-ui-next` 纳入根 `pnpm-workspace.yaml`，维持 `.npmrc` 现有的 **`shamefully-hoist=false`** 严格隔离；
   - **硬性验收红线**：`src/web-ui-next` **严禁依赖**仓库内任何旧 React 18 内部组件包（如 `@openbitfun/ui`、`@openbitfun/design-tokens`、`@openbitfun/theme-openbitfun`、`@openbitfun/flow-chat-presentation` 等）；
   - 在 `src/web-ui-next/vite.config.ts` 强制配置 `resolve.dedupe: ['react', 'react-dom']`；
   - 在 `src/web-ui-next/tsconfig.json` 通过独立 `typeRoots` / `paths` 与自身 `@types/react@19` / `@types/react-dom@19` 完全隔离类型解析，确保现役 `src/web-ui`（React 18.3.1）零串扰、零受影响。
