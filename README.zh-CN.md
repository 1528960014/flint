<div align="center">

**中文** · [English](README.md) · [日本語](README.ja.md)

<br />

<img src="assets/brand/exports/flint-app-icon.svg" alt="Flint Desktop" width="84" height="84" />

# 燧石 · Flint Desktop

**基于 Electron + Rust `flint-daemon` 构建的本地优先 AI 编程与多智能体桌面工作台。**

[![CI](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/ci.yml)
[![Privacy Guard](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml/badge.svg)](https://github.com/YunMengXue42/flint/actions/workflows/privacy.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-2563eb?style=flat-square)](https://github.com/YunMengXue42/flint)

[系统架构](docs/architecture/FLINT_ARCHITECTURE.md) · [桌面运行时](docs/architecture/desktop-runtime.md) · [贡献指南](CONTRIBUTING_CN.md) · [安全策略](SECURITY_CN.md)

</div>

---

**燧石（Flint Desktop）** 是一个本地优先的桌面 AI 编程与多智能体协作工作台，无需注册或登录任何云端账号即可直接使用。打开本地或 SSH 远程项目，在可恢复的持久会话中编写与审查代码、编排多智能体隔离工作树、查看 Git 差异并在集成终端中运行测试。

## 界面预览（`web-ui-next`）

> 新一代渲染器（`src/web-ui-next`）内置 **20-Role `flint.skin` v1** 主题引擎，重点打磨浅色与深色两套主力视觉体验：

| 浅色主题 — Arc 风格轻盈层叠画布 | 深色主题 — Cursor 风格沉静聚焦质感 |
| :---: | :---: |
| <!-- 截图就绪后替换为：![Flint Desktop 浅色主题](docs/images/flint-next-light.png) --> *浅色主题预览图展示位（`docs/images/flint-next-light.png`）*<br/>柔和轻盈的侧栏与嵌入式圆角主画布，细腻发丝线层次与灵动弹簧交互。 | <!-- 截图就绪后替换为：![Flint Desktop 深色主题](docs/images/flint-next-dark.png) --> *深色主题预览图展示位（`docs/images/flint-next-dark.png`）*<br/>深邃低眩光暗色表面、中英文字重精准校准，聚焦代码、终端与多轮 Diff 审查。 |

---

## 核心特性

- **Electron + Rust `flint-daemon` 现代架构** — 轻量沙箱化 Electron 桌面壳（`src/apps/electron`）通过标准输入输出（`stdio`）上的 NDJSON JSON-RPC 2.0 协议与独立的 Rust 守护进程 `flint-daemon` 通信。冷启动轻快、进程边界清晰，摆脱传统重耦合运行时束缚。
- **多引擎会话运行时（原生引擎 + ACP 协议）** — 既可使用燧石原生 Rust 引擎（`flint-kernel` + `flint-harness` + `flint-freehand`）获得内置工具集、上下文压缩与权限确认，也可通过 **Agent Client Protocol（ACP）** 桥接层无缝接入外部智能体：**Antigravity（`agy acp`）、Codex、Claude Code、OMP、OpenCode、Cursor** 及自定义 ACP 服务。
- **Super-Agent L2 / L1 / L0 三层编排** — **L2 首席总管（Chief）** 负责全局巡检、写冲突预警、统一审批门禁与串行合并队列；**L1 专属助手** 拥有独立人格配置与隔离记忆并主导任务；**L0 无状态工作子代理**（`researcher`、`coder`、`frontend`、`verifier`）在隔离 Git Worktree 中并行执行并回传结构化交付报告，配合持久化 **Items** 任务台账追踪全生命周期。
- **Memory 2.0（Markdown 优先的持久记忆）** — 以可读、原子写入、崩溃安全的 Markdown 为唯一事实源，覆盖 `global`、`project`、`assistant`、`session` 四层作用域；本地衍生可随时重建的 SQLite FTS5 全文索引，并支持可选混合向量检索（默认关闭，保护隐私）。
- **桌面原生能力与远程工作区** — 不抢焦点的**桌面常驻卡片（Passive Desktop Cards）**、具备严格 CSP 与权限策略的本地 **Spark 小程序**、**语音输入**（支持本地离线 `sherpa-onnx` 与 OpenAI 兼容 / Gemini 云端转写）、**SSH 远程工作区与 Direct-TCPIP 端口转发**、集成 Git/Diff/PTY 终端、Skills 与 MCP 生态。
- **双前端轨道（`web-ui` 与新一代 `web-ui-next`）** — 现役 `src/web-ui` 与全新构建的 `src/web-ui-next`（React 19 + Tailwind CSS v4 + Base UI + Zustand v5 + 零 `.scss` / 零 Tauri 依赖）共享同一套 Electron 宿主桥接与 Rust `flint-daemon`，通过 `--ui-next` / `--ui-legacy` 随时切换，不影响底层会话与智能体状态。

---

## 系统架构

```mermaid
flowchart TB
    subgraph Renderers["沙箱渲染层（双前端轨道）"]
        Next["web-ui-next (--ui-next)<br/>React 19 · Tailwind v4 · Base UI · Zustand v5"]
        Legacy["web-ui（默认轨道）<br/>现役生产工作台"]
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
        Mem["Memory 2.0<br/>Markdown 事实源 + SQLite FTS5 / 可选向量"]
        Caps["桌面与远控服务<br/>Spark · 语音（sherpa-onnx/云端）· SSH · Git · PTY"]
    end

    Next <--> Preload
    Legacy <--> Preload
    Aux <--> Main
    Preload <-->|"Electron IPC"| Main
    Main <-->|"stdio · NDJSON JSON-RPC 2.0"| RPC

    RPC --> Native
    RPC --> ACP
    RPC --> Orch
    RPC --> Mem
    RPC --> Caps
```

完整的进程调用时序、Super-Agent 拓扑规则与 Memory 2.0 设计说明，请阅读 **[Flint Desktop 现代架构文档](docs/architecture/FLINT_ARCHITECTURE.md)** 与 **[桌面运行时导览](docs/architecture/desktop-runtime.md)**。

---

## 快速开始（从源码开发）

### 环境要求

- **Node.js 24 LTS**（工作区最低要求 `22.12.0`；Electron 单元测试需要 Node 24 原生 TypeScript 与模块 mock 支持）
- **pnpm 10.15.0**（建议通过 Corepack 启用）
- **Rust 稳定版工具链**（`rustup`）以及对应平台的 C/C++ 编译链接器（Windows 需 MSVC，macOS 需 Xcode Command Line Tools，Linux 需 `build-essential`、`cmake`、`pkg-config`）

### 1. 安装依赖并编译 `flint-daemon`

在仓库根目录执行：

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

> `src/apps/electron` 是独立的 Electron 宿主包，根目录的 `pnpm install` 不会安装 Electron 本身。

### 2. 启动桌面端热更新开发

在仓库根目录开启两个终端：终端 1 运行 Vite，终端 2 启动 Electron 宿主。

#### 新一代界面（`web-ui-next`）

```sh
# 终端 1：启动 web-ui-next 开发服务器（http://localhost:1423）
pnpm run dev:web-next

# 终端 2：编译并启动连接 web-ui-next 的 Electron 宿主
pnpm run electron:dev:next
```

#### 默认界面（`web-ui`）

```sh
# 终端 1：生成开发版本元数据并启动 web-ui Vite
pnpm run generate-version:dev
pnpm run dev:web

# 终端 2：将地址设为终端 1 输出的本地 Vite 地址并启动 Electron
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

- 若 `flint-daemon` 二进制位于自定义 Cargo 目标目录，请通过环境变量 `FLINT_DAEMON_BIN` 指定其路径。
- 独立的原生 Freehand CLI / ACP 适配器可通过 `cargo run -p flint-freehand -- --help` 查看用法。
- 若需维护遗留 Tauri 壳（`src/apps/desktop` + `src/web-ui`），请先安装 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/) 再运行 `pnpm run desktop:dev`。

---

## 测试与质量门禁

根据改动范围执行对应的真实校验命令：

```sh
# web-ui-next（类型检查、Vitest 单元测试、生产构建）
pnpm --dir src/web-ui-next run type-check
pnpm --dir src/web-ui-next run test
pnpm --dir src/web-ui-next run build

# Electron 桌面壳（TypeScript 检查、esbuild 打包、Node 单元测试）
npm --prefix src/apps/electron run type-check
npm --prefix src/apps/electron run build
npm --prefix src/apps/electron test

# Electron + web-ui-next 端到端冒烟验证
pnpm run electron:smoke:next

# Rust flint-daemon 与核心 crates
cargo check --locked -p flint-daemon-rpc --bin flint-daemon
cargo test --locked -p flint-daemon-rpc
cargo test --locked -p flint-kernel -p flint-harness -p flint-memory2 -p flint-super-agent

# 现役 web-ui
pnpm --dir src/web-ui run type-check
pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts

# 产品契约、隐私脱敏与品牌红线检查
pnpm run product:check
node scripts/check-repo-hygiene.mjs
node scripts/qa/outbound-allowlist-check.mjs
node scripts/qa/brand-scan.mjs
```

---

## 隐私、安全与脱敏承诺

- **本地优先存储：** 配置、会话历史、Items 任务台账与 Memory 2.0 Markdown 文件均保存在燧石独立的本地目录（含 `.flint` 主目录）中，打开和使用工作台无需任何云端账号。
- **外部流量透明说明：** 本地存储不代表每次对话都完全离线——当你配置了云端大模型服务、外部 ACP 智能体、MCP 工具或云端语音/向量服务时，对应的提示词、代码片段或音频会发送到你明确选定的服务商。Memory 2.0 云端向量默认**关闭**，所有凭据均保存在系统加密凭据库中，不落盘明文配置文件。
- **沙箱隔离边界：** Electron 工作台窗口默认启用 Chromium 沙箱、`contextIsolation: true` 与 `nodeIntegration: false`；Spark 小程序运行在独立来源、严格 CSP 与显式权限授权策略之下。
- **CI 自动化红线门禁：** 仓库通过 [Privacy Guard](.github/workflows/privacy.yml) 与 [Repository Object Sizes](.github/workflows/repository-size.yml) 持续拦截凭据泄漏、个人绝对路径、私网 IP、内网主机别名（`.github/workflows/checks/public_examples.py`）、退役上游域名外联（`scripts/qa/outbound-allowlist-check.mjs`）、用户可见面品牌残留（`scripts/qa/brand-scan.mjs`）以及超大 Git 对象。
- **问题与漏洞反馈：** 公开提交 Issue、日志或截图前请先脱敏密钥、Token、私有路径与会话内容；安全漏洞请通过 [SECURITY_CN.md](SECURITY_CN.md) 私下报告。

---

## 文档与参与贡献

- **[Flint Desktop 现代架构文档](docs/architecture/FLINT_ARCHITECTURE.md)** — Electron + `flint-daemon` + `web-ui-next` + Super-Agent + Memory 2.0 全景说明
- **[桌面运行时导览](docs/architecture/desktop-runtime.md)** — 进程边界与源码入口索引
- **[开发者贡献指南](CONTRIBUTING_CN.md)**（[English](CONTRIBUTING.md)）— 环境配置、目录导览、本地跑测与 PR 提交流程
- **[仓库工程规范](AGENTS-CN.md)**（[English](AGENTS.md)）— 分层约束与验证准则

---

## 致谢与许可证

燧石（Flint）源自 [OpenBitFun](https://github.com/openBitFun/OpenBitFun)，遵循 [MIT 许可证](LICENSE) 开源发布，并保留 CWing 与 Flint 贡献者的版权声明。第三方依赖与随包资源沿用其[各自许可证](THIRD_PARTY_NOTICES.md)。
