**中文** · [English](README.md)

# 燧石 · Flint

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue?style=flat-square)](https://github.com/YunMengXue42/flint)

**燧石 · Flint** 是一个纯净、本地优先（Local-First）、双引擎驱动的 AI Agent 研发工作台，基于 Rust 与 React/Tauri 构建。它将原生持久化的 Rust Agent Runtime 与外部 ACP（Agent Client Protocol）智能体引擎结合在一起——开箱即可 100% 离线启动，无强制云端账号登录、无后台联网上报，并使用独立的 `.flint` 本地数据命名空间。

## 核心设计理念

- **100% 本地优先与离线可用**：桌面端（`flint-desktop`）与命令行（`flint`）在本机直接启动，不依赖在线身份中心、云端中继或在线应用市场。
- **双引擎协同执行**：既可使用内嵌 Rust Agent Runtime（支持持久会话、断点恢复、MCP、Skills、Hooks），也可无缝接入外部 ACP 智能体引擎（如 `agy acp`、Claude Code、Codex、OpenCode）。
- **聚焦核心工程场景**：围绕会话工作区（Session）、任务看板（Todos）、Git、终端（Terminal）、Skills / Agents、本地轻量画布（MiniApp / Pages）与设置构建，移除在线商店、云端个人主页、桌面宠物/桌面卡片以及娱乐类内置小程序等冗余模块。
- **确定性产品装配与轻量皮肤体系**：通过 `products/flint/` 构建期产品契约隔离身份与数据目录，并向 Tailwind v4 + 约 20 角色语义化 JSON 皮肤系统演进。

## 四阶段架构蓝图

详细规划请参阅 [`docs/flint-architecture-blueprint.md`](./docs/flint-architecture-blueprint.md)：

1. **阶段一 · 基座重塑与全栈减脂（M1）**：建立 `flint` 产品身份契约，解耦官方云端鉴权与中继端点，清理 0.2.x 历史迁移与在线市场服务端/前端包，精简冗余场景与重型 GIS 依赖。
2. **阶段二 · Tailwind v4 与 ~20 角色 JSON 皮肤系统（M2）**：收敛庞杂的历史样式变量，建立简洁可热切换的语义化 JSON 主题契约。
3. **阶段三 · Antigravity（`agy acp`）双引擎深度集成（M3）**：打通原生 Rust Runtime 与外部 ACP 引擎的统一会话路由、权限邮箱与工具桥接。
4. **阶段四 · 异步事件驱动子智能体（M4）**：实现非阻塞、可恢复的事件驱动多 Agent 编排与后台任务唤醒机制。

## 从源码构建与运行

### 环境要求

- [Node.js](https://nodejs.org/) 22.12+
- [pnpm](https://pnpm.io/) 10.15+（推荐启用 Corepack）
- [Rust 工具链](https://rustup.rs/)（stable）
- 对应操作系统的 [Tauri v2 前置依赖](https://v2.tauri.app/start/prerequisites/)

### 常用开发命令

```bash
pnpm install
pnpm run product:check        # 校验 products/flint/product.jsonc 与多语言契约
pnpm run desktop:dev          # 启动 Flint 桌面端开发模式（Vite HMR + Rust 自动重编译）
pnpm run cli:dev              # 启动 Flint CLI 开发模式
```

分层边界与定向验证规范请参阅 [`CONTRIBUTING_CN.md`](./CONTRIBUTING_CN.md) 与 [`AGENTS-CN.md`](./AGENTS-CN.md)。

## 致谢与开源许可

燧石 · Flint 基于 MIT 许可的开源项目 [OpenBitFun](https://github.com/openBitFun/OpenBitFun)（`Copyright (c) 2026 CWing`）演进而来，核心代码继续遵循 [MIT License](./LICENSE)。第三方依赖及随包资源的许可证说明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
