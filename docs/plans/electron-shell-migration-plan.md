# Flint 桌面壳 Electron + Rust Daemon 迁移准备方案

> **归档：从 Tauri 迁出的准备方案。** 下文的命令数与勾选项是迁移时的记录，行为等价是目标。现有 Electron 主进程通过 stdio 连接 `flint-daemon`；当前链路见[桌面运行时](../architecture/desktop-runtime.md)，已接入的命令见 [daemon 路由](../../src/crates/flint/daemon-rpc/src/lib.rs)。
> 决策背景：不在意 Electron 带来的数十 MB 安装包体增量，核心目标是用**单 Chromium 内核**消灭 Windows WebView2 / macOS WKWebView / Linux WebKitGTK 的渲染与交互分裂，并在 bitfun 引擎彻底清空后同步推进前端现代化收口。

---

## 1. 现状耦合盘点（实测基线）

### 1.1 Web 前端 (`src/web-ui/src`，4,148 文件)

全仓业务 API 已经统一走 `ITransportAdapter`（`getTransportAdapter()`）。直接 import `@tauri-apps/*` 的非测试文件共 **43 个**（63 处 import），集中在 7 类能力面：

| 能力域 | `@tauri-apps/*` 依赖 | 非测试文件数 | 代表调用点 |
| --- | --- | ---: | --- |
| Transport / RPC | `@tauri-apps/api/core` | 2 | `tauri-adapter.ts`, `appearance-selection-adapter.ts` |
| 事件总线 | `@tauri-apps/api/event` | 15 | `App.tsx`, `AppLayout.tsx`, `FilesPanel.tsx`, `AppUpdateAPI.ts`, `DesktopExternalControlAPI.ts`, `IdeControlEventBus.ts`, `fullscreenChrome.ts`, `windowResize.ts`, `workspaceManager.ts` 等 |
| 系统文件对话框 | `@tauri-apps/plugin-dialog` | 11 | `pickWorkspaceDirectory.ts`, `pickSshPrivateKeyPath.ts`, `RemoteFileBrowser.tsx`, `useInstalledSkills.ts`, `SparkRuntimePanel.tsx`, `useMiniAppBridge.ts`, `MiniAppLibraryView.tsx`, `CharacterPackService.ts`, `savePdfFile.ts`, `sessionMarkdownExport.ts`, `workspaceFileTransfer.ts` |
| 窗口 / Webview / DPI | `@tauri-apps/api/window`, `webview`, `dpi` | 9 | `useWindowControls.ts`, `App.tsx`, `ToolbarMode.tsx`, `ToolbarModeProvider.tsx`, `desktopCardWindow.ts`, `runtime/window.ts`, `windowVisibility.ts`, `useLocalFileDrop.ts`, `useWorkspaceFileDrop.ts` |
| 本地文件读写 | `@tauri-apps/plugin-fs` | 6 | `ExportImageButton.tsx`, `sessionMarkdownExport.ts`, `CodeReviewReportExportActions.tsx`, `localSkinFiles.ts`, `savePdfFile.ts`, `workspaceFileTransfer.ts` |
| 系统路径 | `@tauri-apps/api/path` | 3 | `useMiniAppBridge.ts`, `pickSshPrivateKeyPath.ts`, `ExportImageButton.tsx` |
| 打开外链 / 剪贴板 / 日志 | `plugin-opener`, `plugin-clipboard-manager`, `plugin-log` | 3 | `SystemAPI.ts`, `nativeClipboard.ts`, `logger.ts` |

### 1.2 Rust 桌面宿主 (`src/apps/desktop`)

- `#[tauri::command]`：共 **670** 个（分布在 ~70 个文件，前五位：`commands.rs` 88、`agentic_api.rs` 60、`ssh_api.rs` 34、`git_api.rs` 30、`remote_connect_api.rs` 24）。
- `.emit(...)` 桌面事件推送：**58** 处（仅分布在 **23** 个文件）。
- `tauri::(AppHandle|Window|WebviewWindow|Manager|Emitter|State)` 引用：**225** 处（分布在 **57** 个文件）。

---

## 2. 目标架构：Electron Shell + Rust Sidecar Daemon

```
┌────────────────────────────────────────────────────────────────────┐
│  Electron Renderer (Chromium 单内核)                                │
│  React Web UI ──▶ @/infrastructure/desktop-host (零 @tauri-apps)   │
│                 ──▶ ITransportAdapter (ElectronTransportAdapter)   │
└───────────────────────────────┬────────────────────────────────────┘
                                │ contextBridge (`window.__FLINT_DESKTOP_HOST__`)
┌───────────────────────────────▼────────────────────────────────────┐
│  Electron Main + Preload (`src/apps/electron`)                     │
│  - 原生窗口/无边框拖拽/毛玻璃/托盘/快捷键/多窗口卡片/原生文件拖放     │
│  - 原生 dialog / opener / clipboard / path / local fs 桥接          │
│  - 启动并守护 `flint-daemon` 子进程，通过本地 IPC / Loopback WS 转发  │
└───────────────────────────────┬────────────────────────────────────┘
                                │ JSON-RPC 2.0 (snake_case command + event stream)
┌───────────────────────────────▼────────────────────────────────────┐
│  Rust Sidecar Daemon (`flint-daemon`)                              │
│  - 复用全部 Rust 业务服务 + flint-kernel / flint-harness / freehand │
│  - HostEventSink trait 替代 tauri::AppHandle::emit                 │
│  - CommandDispatcher 复用 670 个业务 handler（无需逐一重写 DTO）      │
└────────────────────────────────────────────────────────────────────┘
```

### 关键设计原则
1. **命令名零重写**：Electron 侧的 `ElectronTransportAdapter` 继续透传现有 `snake_case` 命令名与参数结构（如 `get_config`、`start_dialog_turn`、`git_status`），与 `TauriTransportAdapter` 保持 100% 行为等价；全部 200+ 前端 Service API 零改动切换。
2. **单一宿主契约 (`FlintDesktopHostBridge`)**：Electron `preload.ts` 通过 `contextBridge.exposeInMainWorld('__FLINT_DESKTOP_HOST__', ...)` 注入统一接口；前端只消费 `@/infrastructure/desktop-host`，内部自动按 `electron -> tauri -> web` 路由。
3. **只减不增防回归**：引入 `scripts/audit-tauri-coupling.mjs` 守卫脚本，锁死当前 43 个遗留文件基线，任何新代码禁止直接 `import '@tauri-apps/*'`。

---

## 3. 四波演进路线

### Prep Wave 1（现在即落地，零破坏）
- [x] 建立宿主无关抽象层 `src/web-ui/src/infrastructure/desktop-host/`（`types`, `runtime`, `dialog`, `path`, `opener`, `index`）。
- [x] `infrastructure/runtime/environment.ts` 接入 `Electron` 宿主识别（`isElectronRuntime`, `isDesktopRuntime`, `supportsNativeWindowControls` 同时识别 Tauri 与 Electron）。
- [x] 新增 `ElectronTransportAdapter` 并接入 `infrastructure/api/adapters/index.ts`（`detectEnvironment()` 返回 `'electron' | 'tauri' | 'web'`）。
- [x] 新增 `scripts/audit-tauri-coupling.mjs` 基线卡点脚本，防止新的 `@tauri-apps/*` 耦合继续渗入。

### Prep Wave 2（已完成核心迁出：业务层直引从 42 文件压降至 6 文件）
- [x] **Batch 2A（对话框 + 路径 + 外链 + 本地 FS + 剪贴板）**：`useInstalledSkills`、`SparkRuntimePanel`、`useMiniAppBridge`、`MiniAppLibraryView`、`RemoteFileBrowser`、`ExportImageButton`、`sessionMarkdownExport`、`CodeReviewReportExportActions`、`CharacterPackService`、`savePdfFile`、`SystemAPI`、`nativeClipboard`、`workspaceFileTransfer` 全部切到 `@/infrastructure/desktop-host`。
- [x] **Batch 2B（事件总线 + 本地直调）**：`appearance-selection-adapter`、`figureInspectionBridge`、`AppUpdateAPI`、`DesktopExternalControlAPI`、`useWindowsFileDropPreview`、`fullscreenChrome`、`sceneBackdrop`、`windowResize`、`workspaceManager`、`IdeControlEventBus`、`ActiveEditTargetService`、`FilesPanel`、`AppLayout`、`FingerprintBrowserSection`、`sshApi`、`useFlowChat` 全部切到 `listenDesktopEvent` / `emitDesktopEvent` / `invokeDesktopHost`。
- [x] **Batch 2C（窗口基础能力 + 文件拖放 + 桌面卡片）**：`App.tsx`、`ToolbarMode`、`desktopCardWindow`、`useLocalFileDrop`、`useWorkspaceFileDrop` 全部切到 `desktop-host/window`。
- [ ] **仅余 6 个底层平台文件留待 Wave 4 Electron 主进程对齐**：`useWindowControls.ts`、`ToolbarModeProvider.tsx`、`localSkinFiles.ts`、`runtime/window.ts`、`runtime/windowVisibility.ts`、`shared/utils/logger.ts`（已由 `scripts/audit-tauri-coupling.mjs` 锁死上限为 6，零新增渗漏）。

### Prep Wave 3（Rust 侧去 Tauri 事件耦合 + Daemon 拆出）
- [x] **Wave 3A（已完成）**：新增 `src/apps/desktop/src/host_events.rs`（`HostEventSink` trait + `TauriHostEventSink` + `BroadcastHostEventSink` + 全局事件 tap 通道），在 `lib.rs` `setup()` 安装，并将 **18 个业务 Rust 模块**全部迁离 `tauri::Emitter`；`scripts/audit-tauri-coupling.mjs` 同步锁死 Rust `tauri::Emitter` 遗留上限为 6 个纯窗口/Chrome 底层文件。
- [x] **Wave 3B-1（底座 + 首批 26 个真实业务命令已落地）**：新增零 Tauri 依赖独立 crate `src/crates/flint/daemon-rpc/Cargo.toml` 与可执行文件 `flint-daemon --stdio`，实现 NDJSON JSON-RPC 2.0 并发路由、`DaemonEventBus` 推送，并已按前端契约接通 **Config（原子读写 + `config://changed`）、I18n、Workspace + 本地目录/文件读取** 共 26 个真实命令，且通过 `Electron ↔ Rust flint-daemon.exe` 实进程端到端测试。
- [ ] **Wave 3B-2（Phase 5B bitfun 清空后）**：把去 Tauri 化后的 `flint-kernel` / Git / Terminal / MCP / Skills 等其余业务命令批量挂载到 `DaemonRouter`。

### Prep Wave 4（Electron 壳上线 + 前端工艺升级）
- [x] **Wave 4A（Electron 壳骨架 + 托盘/窗口状态持久化 + Kettu 工艺先行版已落盘）**：
  - 独立工程 `src/apps/electron/`（`main.ts`、`preload.ts`、`protocol.ts`、`daemonClient.ts`、`tray.ts`、`windowState.ts`、`daemonClient.test.ts`）完整实现 `window.__FLINT_DESKTOP_HOST__` 并通过真实 Rust 进程联调。
  - 前端双端（Tauri + Electron）已先行落地 **Kettu 风格居中模态设置浮层**（`SettingsModalOverlay`，`min(1060px, calc(100% - 64px))`、16px 圆角、0.5px 发丝线、背后保留半透明主工作区、`Esc`/遮罩退出守卫）与 **中文字体按字重区间锁重（`Flint Platform Chinese`）**。
- [ ] **Wave 4B（`flint-daemon` 联调 + 双端验收）**：接入 `flint-daemon` 二进制，完成 Windows / macOS 无边框标题栏、亚克力/Mica/Vibrancy、托盘、全局快捷键、文件拖放、多窗口桌面卡片、自动更新、DevTools 与内存水位验收。
- [ ] Electron 切主后，再按模块渐进升级前端：React 19、Tailwind v4 token 收口、Base UI 浮层体系与渲染瘦身。
