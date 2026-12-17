<div align="center">

**中文** · [English](README.md) · [日本語](README.ja.md)

<br />

<img src="assets/brand/exports/flint-app-icon.svg" alt="Flint Desktop" width="84" height="84" />

# 燧石 · Flint Desktop

**基于 Electron + Rust `flint-daemon` 构建的本地优先 AI 编程、多智能体编排与端到端加密协作桌面工作台。**

[![CI](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml)
[![Privacy Guard](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-2563eb?style=flat-square)](https://github.com/YunMengXue42/flint)

[系统架构](docs/architecture/FLINT_ARCHITECTURE.md) · [协作房间 RFC](docs/architecture/collab-room.md) · [双 Dot 桥接指南](docs/guides/collab-room-dot-setup.md) · [贡献指南](CONTRIBUTING_CN.md) · [安全策略](SECURITY_CN.md)

</div>

---

**燧石（Flint Desktop）** 是一个本地优先的桌面 AI 编程与多智能体协作工作台，无需注册或登录任何燧石云端账号即可直接使用。打开本地或 SSH 远程项目，在可恢复的持久会话中调用原生 Rust 引擎或外部 ACP 智能体、编排隔离 Git Worktree 多子代理、通过端到端加密 Collab Room 进行跨主机人机协同，并在严格的安全与隐私边界内完成研发交付。

## 全新 Prism 四大旗舰主题

燧石采用统一的语义设计 Token 体系，内置 **4 套全新 Prism 旗舰主题**，并支持光学材质双态切换（默认 `reducedBlur` 干爽实体模式，按需可切全磨砂光学玻璃）：

| 主题 ID | 色彩模式 | 视觉调性与质感 |
| :--- | :---: | :--- |
| **`flint-prism-obsidian`** | 深色 | 冷调石墨黑曜石，五层光学层级、低眩光柔润字色与冰钴蓝高光强调色。 |
| **`flint-prism-warm`** | 深色 | 深烘焙浓缩咖啡炭黑，针对低蓝光长时间阅读调校，搭配暖陶土琥珀光学高光。 |
| **`flint-prism-crystal`** | 浅色 | 清冽高山日光画布，冰川薄雾侧栏、层叠雪白表面与深邃蓝宝石强调色。 |
| **`flint-prism-alabaster`** | 浅色 | 典藏画廊石膏纸面，亚麻色侧栏、温润深褐墨字与窑变赤陶强调色。 |

> 新一代渲染器（`src/web-ui-next`，通过 `--ui-next` 启用）同时支持 20-Role `flint.skin` v1 JSON 主题引擎与自定义皮肤导入。

---

## 核心特性

- **Electron + Rust `flint-daemon` 双进程现代架构** — 沙箱化 Electron 桌面宿主（`src/apps/electron`）通过标准输入输出（`stdio`）上的 NDJSON JSON-RPC 2.0 协议与独立的 Rust 守护进程 `flint-daemon` 通信。冷启动轻快、进程边界清晰，同时支撑双前端轨道（`src/web-ui` 现役生产工作台与 `src/web-ui-next` React 19 + Tailwind v4 + Base UI + Zustand v5）。
- **多引擎会话运行时（原生 Rust + ACP 桥接）** — 既可使用燧石原生 Rust 引擎（`flint-kernel` + `flint-harness` + `flint-freehand`）获得内置工具集、上下文压缩、Checkpoint 回滚与权限确认，也可通过 **Agent Client Protocol（ACP）** 桥接层无缝接入外部智能体：**Antigravity（`agy acp`）、Codex、Claude Code、OMP、OpenCode、Cursor** 及自定义 ACP 服务。
- **Super-Agent L2 / L1 / L0 三层编排** — **L2 首席总管（Chief）** 负责全局巡检、写冲突预警、统一审批门禁与串行合并队列；**L1 专属助手** 拥有独立人格配置与隔离记忆并主导任务；**L0 无状态工作子代理**（`researcher`、`coder`、`frontend`、`verifier`）在隔离 Git Worktree 中并行执行，依托持久化 **Items** 台账（`flint-items`）与 MCP 编排服务（`flint-mcp-orchestration`）全链路追踪。
- **端到端加密 Collab Room + 原生双 Dot 桥接** — 跨主机人机联合协作房间基于 **Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM** 构建，经由无状态、零数据库的盲中继服务器（`flint-relay-server` `/v2/room`，具备有界密文环形缓冲与房主签名 `auth_tag` 轮换逐出机制）实现零明文转发。内置 **Collab-Dot MCP HTTP 桥接**，原生支持将多个云端 ChatGPT Dot（如 `Dot-1` Builder 与 `Dot-2` Reviewer）接入房间，提供 HMAC-SHA256 签名 Webhook、防乒乓跳数熔断与本地物理隔离凭据库。
- **Memory 2.0（Markdown 优先的持久记忆）** — 以可读、原子写入、崩溃安全的 Markdown 为唯一事实源，覆盖 `global`、`project`、`assistant`、`session` 及房间隔离 `room` 作用域；本地衍生可随时重建的 SQLite FTS5 全文索引，并支持可选混合向量检索（默认关闭）。
- **桌面原生能力与远程工作区** — 不抢焦点的**桌面常驻卡片（Passive Desktop Cards）**、具备严格 CSP 与显式权限策略的本地 **Spark 小程序**、**语音输入**（本地离线 `sherpa-onnx` + 可选云端 STT）、**SSH 远程工作区与 Direct-TCPIP 端口转发**、集成 Git/Diff/PTY 终端、Skills 与 MCP 生态。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Renderers["沙箱渲染层（双前端轨道 + Prism 四大主题）"]
        WebUI["web-ui（默认轨道）<br/>现役生产工作台 · 4 套 Prism 旗舰主题"]
        WebNext["web-ui-next (--ui-next)<br/>React 19 · Tailwind v4 · Base UI · Zustand v5"]
        Aux["桌面常驻卡片 &amp; Spark 独立窗口"]
    end

    subgraph Electron["Electron 桌面宿主（src/apps/electron）"]
        Preload["上下文隔离 Preload<br/>window.__FLINT_DESKTOP_HOST__"]
        Main["Electron 主进程<br/>窗口管理 · IPC 路由 · 系统托盘 · 通知浮层"]
    end

    subgraph Daemon["Rust 核心守护进程 — flint-daemon（src/crates/flint/daemon-rpc）"]
        RPC["NDJSON JSON-RPC 2.0 路由与事件总线"]
        Native["原生引擎<br/>flint-kernel · flint-harness · flint-freehand"]
        ACP["ACP 桥接层（openbitfun-acp）<br/>Antigravity · Codex · Claude · OMP · OpenCode"]
        Orch["Super-Agent（L2 → L1 → L0）<br/>Items 台账 · MCP 编排服务"]
        Collab["Collab Room &amp; 原生双 Dot 桥接<br/>E2EE 本地日志 · MemoryFirewall · MCP Webhook"]
        Mem["Memory 2.0<br/>Markdown 事实源 + SQLite FTS5 / 可选向量"]
        Caps["桌面与远控服务<br/>Spark · 语音 · SSH · Git · PTY"]
    end

    subgraph Remote["零知识盲中继 &amp; 云端连接器"]
        Relay["flint-relay-server (/v1/tunnel &amp; /v2/room)<br/>无状态 · 零数据库 · 有界密文环形缓冲"]
        Dots["外部 ChatGPT Dots（Dot-1 Builder / Dot-2 Reviewer）<br/>HTTPS 隧道 → 本地 Collab-Dot MCP 桥接"]
    end

    WebUI <--> Preload
    WebNext <--> Preload
    Aux <--> Main
    Preload <-->|"Electron IPC"| Main
    Main <-->|"stdio · NDJSON JSON-RPC 2.0"| RPC

    RPC --> Native
    RPC --> ACP
    RPC --> Orch
    RPC --> Collab
    RPC --> Mem
    RPC --> Caps

    Collab <==|"AES-256-GCM 端到端密文"|==> Relay
    Collab <-->|"HMAC-SHA256 + Bearer MCP"| Dots
```

深入阅读：**[Flint Desktop 现代架构文档](docs/architecture/FLINT_ARCHITECTURE.md)** · **[桌面运行时导览](docs/architecture/desktop-runtime.md)** · **[Collab Room 架构 RFC](docs/architecture/collab-room.md)** · **[原生双 Dot 部署指南](docs/guides/collab-room-dot-setup.md)**。

---

## 快速开始（从源码开发）

### 环境要求

- **Node.js 24 LTS**（工作区最低要求 `22.12.0`；Electron 单元测试需要 Node 24 原生 TypeScript 与模块 mock 支持）
- **pnpm 10.15.0**（根目录 `packageManager` 锁定，建议通过 Corepack 启用）
- **Rust 稳定版工具链**（`rustup`）以及对应平台的 C/C++ 编译链接器（Windows 需 MSVC，macOS 需 Xcode Command Line Tools，Linux 需 `build-essential`、`cmake`、`pkg-config`）

### 1. 安装依赖并编译 `flint-daemon`

在仓库根目录执行：

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
node src/crates/flint/spark-runtime/src/builtin/assets/ppt-live/build-openbitfun.mjs
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

> `src/apps/electron` 是独立的 Electron 宿主包，根目录的 `pnpm install` 不会安装 Electron 本身。也可以直接运行 `node src/apps/electron/build-daemon.mjs --stage` 一键生成内置 Spark 资产并编译暂存 Release 版守护进程。

### 2. 启动桌面端热更新开发

在仓库根目录开启两个终端：终端 1 运行 Vite，终端 2 启动 Electron 宿主。

#### 默认界面（`web-ui`）

```sh
# 终端 1：生成开发版本元数据并启动 web-ui Vite
pnpm run generate-version:dev
pnpm run dev:web

# 终端 2：将地址设为终端 1 输出的本地 Vite 地址并启动 Electron
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

#### 新一代界面（`web-ui-next`）

```sh
# 终端 1：启动 web-ui-next 开发服务器（http://localhost:1423）
pnpm run dev:web-next

# 终端 2：编译并启动连接 web-ui-next 的 Electron 宿主
pnpm run electron:dev:next
```

- 若 `flint-daemon` 二进制位于自定义 Cargo 目标目录，请通过环境变量 `FLINT_DAEMON_BIN` 指定其路径。
- 本地或独立 VPS 启动盲中继服务：`cargo run --locked -p flint-relay-server --bin flint-relay -- --bind 0.0.0.0:18791`。
- 独立的原生 Freehand CLI / ACP 适配器可通过 `cargo run -p flint-freehand -- --help` 查看用法。
- 若需维护遗留 Tauri 壳（`src/apps/desktop` + `src/web-ui`），请先安装 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/) 再运行 `pnpm run desktop:dev`。

---

## 测试、远程构建与质量门禁

> **轻薄本远程构建提示**：在 16 GB 内存笔记本上编译全量 Rust Workspace 或执行重型前端打包容易触发内存吃紧。建议将 `cargo test` 与跨平台构建卸载至独立的 Linux 远程构建机（SSH）或交给 GitHub Actions 矩阵自动验证。

根据改动范围执行对应的真实校验命令：

```sh
# Rust 核心、Collab Room、Relay 与 Daemon crates
cargo check --locked -p flint-daemon-rpc --bin flint-daemon
cargo test --locked -p flint-relay-server
cargo test --locked -p flint-collab-room -p flint-collab-protocol
cargo test --locked -p flint-kernel -p flint-harness -p flint-memory2 -p flint-super-agent -p flint-items

# Electron 桌面壳（TypeScript 检查、esbuild 打包、Node 单元测试）
npm --prefix src/apps/electron run type-check
npm --prefix src/apps/electron run build
npm --prefix src/apps/electron test

# web-ui-next（类型检查、Vitest 单元测试、生产构建与冒烟）
pnpm --dir src/web-ui-next run type-check
pnpm --dir src/web-ui-next run test
pnpm --dir src/web-ui-next run build
pnpm run electron:smoke:next

# 现役 web-ui
pnpm run check:web
pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts

# 隐私、外联白名单、GitHub CI 配置与仓库卫生门禁
pnpm run check:repo-hygiene
pnpm run check:github-config
pnpm run product:check
node scripts/qa/outbound-allowlist-check.mjs
node scripts/qa/brand-scan.mjs
```

---

## 安全边界与隐私脱敏承诺

- **本地优先存储与房间记忆防火墙：** 配置、会话历史、Items 任务台账与 Memory 2.0 Markdown 文件均保存在燧石独立的本地目录（含 `.flint` 主目录）中。在 Collab Room 场景下，`MemoryAccessPolicy::RoomIsolated` 在引擎层物理阻断私人 `Global` 与 `Assistant` 记忆的检索、注入与写入。
- **零信任盲中继与隔离 Dot 凭据：** `flint-relay-server` 零账号、零数据库、零明文知识；房间消息全程 `AES-256-GCM` 端到端加密，房主签名轮换 `room_auth_tag` 可即时踢出撤销成员。Collab-Dot 桥接密钥（`bearer_token`、`signing_secret`、`callback_url`）仅存放在本机 `.flint/collab/dot_bridge.sqlite3`，绝不写入任何房间事件。
- **外部流量透明说明：** 本地存储不代表每次对话都完全离线——当你配置了云端大模型服务、外部 ACP 智能体、MCP 工具或云端语音/向量服务时，仅会向你明确选定的服务商发送对应提示词、代码片段或音频。Memory 2.0 云端向量默认**关闭**，所有凭据保存在系统加密凭据库中。
- **沙箱隔离边界：** Electron 工作台窗口默认启用 Chromium 沙箱、`contextIsolation: true` 与 `nodeIntegration: false`；Spark 小程序运行在独立来源、严格 CSP 与显式权限策略之下。
- **CI 自动化红线门禁：** 每次 PR 均受 [CI](.github/workflows/ci.yml)、[Privacy Guard](.github/workflows/privacy.yml) 与 [Repository Object Sizes](.github/workflows/repository-size.yml) 守护，自动拦截凭据泄漏、个人绝对路径、私网 IP、内网主机别名（`.github/workflows/checks/public_examples.py`）、退役上游外联（`scripts/qa/outbound-allowlist-check.mjs`、`scripts/qa/outbound-hosts-check.mjs`）、用户可见面品牌残留（`scripts/qa/brand-scan.mjs`）以及超大 Git 对象。
- **问题与漏洞反馈：** 公开提交 Issue、日志或截图前请先脱敏密钥、Token、私有路径与会话内容；安全漏洞请通过 [SECURITY_CN.md](SECURITY_CN.md) 私下报告。

---

## 文档与参与贡献

- **[Flint Desktop 现代架构文档](docs/architecture/FLINT_ARCHITECTURE.md)** — Electron + `flint-daemon` + `web-ui-next` + Super-Agent + Memory 2.0 全景说明
- **[Collab Room 架构 RFC](docs/architecture/collab-room.md)** & **[原生双 Dot 部署指南](docs/guides/collab-room-dot-setup.md)** — 端到端加密多主机协作与 ChatGPT Dot 桥接
- **[桌面运行时导览](docs/architecture/desktop-runtime.md)** — 进程边界与源码入口索引
- **[开发者贡献指南](CONTRIBUTING_CN.md)**（[English](CONTRIBUTING.md)）— 环境配置、目录导览、本地跑测与 PR 提交流程
- **[仓库工程规范](AGENTS-CN.md)**（[English](AGENTS.md)）— 分层约束与验证准则

---

## 致谢与许可证

燧石（Flint）源自 [OpenBitFun](https://github.com/openBitFun/OpenBitFun)，遵循 [MIT 许可证](LICENSE) 开源发布，并保留 CWing 与 Flint 贡献者的版权声明。第三方依赖与随包资源沿用其[各自许可证](THIRD_PARTY_NOTICES.md)。
