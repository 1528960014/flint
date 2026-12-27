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

## Linux 交叉构建 Windows x64

在仓库根运行 `node src/apps/electron/build-daemon.mjs --xwin --offline`（需要预热 Cargo 与 xwin 缓存），并运行 `node scripts/prepare-node-runtime.mjs --target win32-x64` 准备并校验随包内置 Node.js 22+（`resources/node/win32-x64/node.exe`）。daemon 入口使用与原生构建相同的产品投影，成功后在目标文件旁生成 `.flint-build.json`。不要用裸 `cargo xwin build` 或手写构建回执。将 `FLINT_DAEMON_BIN` 指向本次 `x86_64-pc-windows-msvc/release/flint-daemon.exe`，再运行 electron-builder（`--win nsis portable --x64`）；跨平台 afterPack 会核对 daemon 的版本、目标、产品信息及 SHA-256，并强制校验 `resources/node/node.exe` 的 size 与 SHA-256（缺包或摘要不符直接失败）。回执留在构建目录，不随包分发。

回执只能防止错包，不能证明运行行为。分发前在 Windows 分别解出安装包和便携包，执行 `node src/apps/electron/verify-daemon.mjs <解包后的resources/bin/flint-daemon.exe>`。再以该文件为 `FLINT_DAEMON_BIN` 运行 `node src/apps/electron/tests/regression/reasoning-wire.mjs`，验证隔离的 ACP 与原生会话。失败不得发布。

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

## Windows 前台性能基线

在**可交互、未锁屏的 Windows 桌面**上预留约两分钟前台时间，在仓库根目录运行：

```powershell
pnpm --dir src/apps/electron run perf:baseline
# 可选：在已有的本地目录下创建独立结果目录（不会覆盖旧报告）
pnpm --dir src/apps/electron run perf:baseline --out D:\PerfResults
```

此命令不安装、不重编、不打包。需要已安装的 Electron、可用的 Windows PowerShell、壳内 `dist/main.js`、`dist/preload.js`、**同壳的** `dist/bin/flint-daemon.exe` 和仓库根 `dist/index.html`。它直接启动生产 package，不使用开发服务器、其它 Cargo target 或运行中的 daemon。启动时比对本次子进程 PID 与 `daemon_ping.pid`，校验实际提供的 index 和主模块 SHA-256，以及 profile、硬件适配器和 GPU 合成状态。

- **隔离**：复用 `tests/regression/sandbox.mjs` 的全新临时 HOME、APPDATA、Flint 配置/数据、工作区及 Chromium userData/sessionData。模型/更新源是本轮随机 loopback 端口；代理不转发，Chromium 拦截其它 HTTP(S)/WS(S) 请求。不读取用户模型凭据，不连接现有 Chrome，不提交对话或派发任务。
- **负载**：欢迎页、个人概览、普通三轮会话各静置 16 秒；随后通过 CDP 连续输入 96 字符、对读回验证过的 96 轮历史发送 48 次滚轮、在短/长会话之间切换 8 次、进入 Super-Agent，并对本地 Markdown 预览做 3 次局部刷新。分别检查草稿内容、实际滚动距离、选中行和已水合的 turn、预览子树重挂载与文件版本。夹具写入、切页准备、探针校准不计入静置时间。
- **口径**：硬件合成窗口保持可见、聚焦。静置时不启动连续探针 RAF，仅计算主文档应用实际执行的 RAF 回调；静置的帧间隔是有应用回调的帧之间的间距，**不是屏幕 FPS**。交互时额外使用独立 RAF 帧时钟，不计入应用 RAF 次数。Long Task 取 `duration > 50 ms`，P95 用最近秩；无样本为 `—`，不填零。
- **四层对时**：主进程单调时钟为公共时间线，CDP 往返校准 renderer 时间；隐藏的 PowerShell 采样器每秒及每个窗口两端只读取这次实例的已知 PID。CPU 为累计处理器时间的差值（毫秒，不是整机占用率）；内存为工作集 / 私有提交字节。GPU 有多个 PID 时按同一采样点求和。IPC 分别计生产壳调用（`rpc:` 命令或通道）及送达主帧的 `event:` 推送，不包含 CDP 探针或 Chromium 内部 IPC。
- **报告**：默认写到命令打印的 `%TEMP%\flint-perf-baseline-*\`。`baseline.md` 提供分场景 CPU、内存、RAF、IPC Top、长任务和帧间隔表；`baseline.json` 保留产物指纹、机器/显示信息、逐 PID 样本、时钟边界、CDP 指标、帧时间戳、IPC 事件名和交互证据。比较时保持产物、显示器刷新率/缩放、电源模式及前台负载一致。
- **门禁含义**：验证数据是否可信，不预设性能达标线。采样时不要切走、最小化或遮挡窗口。失焦、缺少场景证据、PID/计数器异常、daemon 重启/强杀/残留均不算通过。仅在进程退出并清理临时 profile 后发布有效报告；失败轮次非零退出，诊断文件为 `invalid.json`。

统计口径可单独验证：`node --test src/apps/electron/tests/perf/report.test.mjs`（不启动桌面）。
