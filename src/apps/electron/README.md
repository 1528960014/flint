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

## 本地真机回归门禁

在仓库根目录运行：

```powershell
pnpm --dir src/apps/electron run regression
```

**前置条件**：Node 22.18+ 或 24、已安装的 Electron 依赖、已构建的默认桌面渲染器（仓库根目录 `dist/index.html`），以及匹配版本的本机 `flint-daemon`。可用 `FLINT_DAEMON_BIN` 显式指定可执行文件；否则优先使用壳内 `dist/bin`，再检查 Cargo target 的 release/debug。缺少产物会失败，不降级为 UI-only。命令仅重建壳的 main/preload，不构建前端、Rust 或安装包。

门禁以隐藏的真实窗口运行，走生产 preload → Electron IPC → daemon stdio 链路：

- 点击侧栏，在 ask、自动审批、完全访问、Chief 实际派发的只读会话和本地 ACP 会话之间切换，再切回原会话。检查活动会话 ID、可见权限文案、模型和推理标签，以及派发记录的 `max` / `priority`。
- 在聊天输入框提交 `/compact`，将实际 RPC 回执的 turnId 与完成事件、模型摘要、恢复后的压缩记录对应起来；检查压缩配置读回及落盘。
- 实测 OpenAI / Anthropic / Gemini 模型发现、连接成功及 401 失败、技能扫描、Spark 目录与表面、Slipwing 状态和 Super-Agent 概览。
- 从首个文档开始采集 AppErrorBoundary、未捕获异常、控制台错误和后台 IPC 调用。只有两个故意构造的非法派活请求必须按指定原因拒绝；其它拒绝均失败。退出后验证 daemon 未重启、未被强杀、退出码为 0，且 daemon 和 ACP 夹具 PID 均已消失。

每轮新建并清理临时目录，重定向 Flint、OpenBitFun、OS 用户目录及 Chromium profile，不继承用户模型凭据或开发服务器地址。模型和更新源仅使用随机端口的 loopback HTTP 服务，ACP 使用本地 stdio 夹具，不需要联网或登录。失败时命令非零退出并打印场景或错误明细。

配套检查：`pnpm --dir src/apps/electron typecheck`、`pnpm --dir src/apps/electron test`、`pnpm --dir src/apps/electron smoke`。单测也使用隔离目录，有真实 daemon 时自动运行对应的可选用例；smoke 保留首屏探针，不能替代 regression。
