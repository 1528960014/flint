# Flint Electron Desktop Shell (`src/apps/electron`)

单 Chromium 内核桌面壳骨架，通过 `contextBridge` 向 `src/web-ui` 注入 `window.__FLINT_DESKTOP_HOST__`（与 `src/web-ui/src/infrastructure/desktop-host/types.ts` 契约 100% 对齐），并通过 stdio NDJSON JSON-RPC 2.0 驱动 Rust `flint-daemon` Sidecar。

## 目录结构

- `src/protocol.ts`：主进程与 Preload 共享的 IPC 通道表，以及与 Rust `HostEventEnvelope` 对齐的 JSON-RPC 2.0 帧定义。
- `src/daemonClient.ts`：`flint-daemon` 子进程生命周期与请求/事件分发客户端。
- `src/preload.ts`：安全隔离的 `window.__FLINT_DESKTOP_HOST__` 注入层（`contextIsolation: true`, `sandbox: true`）。
- `src/main.ts`：Electron 主进程入口（窗口、托盘、原生对话框、本地文件系统、剪贴板、外链打开与 daemon 桥接）。

## 本地联调（按需安装，不干扰当前 Tauri 构建）

```powershell
# 1. 在 Electron 壳目录单独安装依赖
pnpm --dir src/apps/electron install

# 2. 启动 Vite 前端热更新（另一终端）
pnpm run dev:web

# 3. 指向 Vite 开发地址启动 Electron 壳（可选附加 FLINT_DAEMON_BIN 指向 flint-daemon 可执行文件）
$env:FLINT_RENDERER_URL = "http://localhost:1420"
pnpm --dir src/apps/electron dev
```
