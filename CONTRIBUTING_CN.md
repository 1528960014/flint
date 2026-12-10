# 参与贡献 · Contributing to Flint Desktop

[English](CONTRIBUTING.md) · **中文**

感谢你参与共建 **燧石（Flint Desktop）**！项目总览请先查阅 [中文 README](README.zh-CN.md) 或 [English README](README.md)；进行跨层改动前，建议先阅读 [Flint Desktop 现代架构文档](docs/architecture/FLINT_ARCHITECTURE.md) 与 [桌面运行时导览](docs/architecture/desktop-runtime.md)。

本指南面向现代 **Electron + Rust `flint-daemon` + `web-ui-next` / `web-ui`** 架构的日常源码开发、本地跑测与 PR 提交流程。

---

## 1. 开发环境要求

- **Git**
- **Node.js 24 LTS**（根目录 `package.json` 最低要求 `>=22.12.0`；推荐使用 Node 24，因 `src/apps/electron` 单元测试依赖 Node 原生 TypeScript 执行与模块 mock 能力）
- **pnpm 10.15.0**（根目录 `package.json` 中由 `packageManager` 锁定，建议通过 `corepack enable` 启用）
- **Rust 稳定版工具链**（通过 `rustup` 安装）及对应平台的 C/C++ 编译链接环境：
  - **Windows：** Visual Studio Build Tools（MSVC 工具链）
  - **macOS：** Xcode Command Line Tools
  - **Linux：** `build-essential`、`cmake`、`pkg-config` 以及发行版自带的 Chromium/Electron 桌面运行库（Electron 架构**不需要** WebKitGTK）

### 安装依赖并编译 `flint-daemon`

在仓库根目录执行：

```sh
corepack enable
pnpm install --frozen-lockfile
npm --prefix src/apps/electron install --no-package-lock
cargo build --locked -p flint-daemon-rpc --bin flint-daemon
```

- [pnpm 工作区](pnpm-workspace.yaml) 覆盖 `src/web-ui-next`、`src/web-ui`、`design-system` 与共享包。
- `src/apps/electron` 是**独立 Electron 宿主包**（不在根 pnpm workspace 内），根目录 `pnpm install` 不会安装 Electron 本体；请勿在根目录或 `src/apps/electron` 提交多余的 `package-lock.json`。

---

## 2. 仓库目录导览

| 目录路径 | 职责说明 |
| --- | --- |
| `src/apps/electron/` | Electron 桌面宿主壳（`main.ts`、`preload.ts`、`windows.ts`、`daemonClient.ts`、`tray.ts`、`passiveDesktopCard.ts`、`notificationOverlay.ts`） |
| `src/web-ui-next/` | 新一代前端渲染器（React 19 + Tailwind CSS v4 + Base UI + Zustand v5，`--ui-next`，零 `@tauri-apps/*`、零 `.scss`） |
| `src/web-ui/` | 默认现役生产工作台渲染器 |
| `src/crates/flint/daemon-rpc/` | 独立 Rust 守护进程 `flint-daemon`（`stdio` NDJSON JSON-RPC 2.0 路由、ACP 桥接、语音运行时、SSH 转发、Spark 桥接） |
| `src/crates/flint/kernel/` | 原生 Rust 智能体核心引擎（模型/工具循环、会话树、Steering 队列、上下文压缩） |
| `src/crates/flint/harness/` | `flint-kernel` 进程内工具与预设装配层 |
| `src/crates/flint/freehand/` | 面向原生 Kernel + Harness 的独立 CLI 与 ACP 适配器 |
| `src/crates/flint/super-agent/` | Super-Agent L2 Chief / L1 助手 / L0 Worker 三层编排、统一审批门禁与串行合并队列 |
| `src/crates/flint/memory2/` | Markdown 优先的四作用域持久记忆 + 可重建 SQLite FTS5 / 可选混合向量索引 |
| `src/crates/flint/items/` | 带乐观锁版本控制的持久化工作台账 |
| `src/crates/flint/mcp-orchestration/` | 提供多智能体编排、Worker、Items、Memory、后台任务与指纹浏览器工具的 MCP 服务 |
| `src/crates/flint/spark-runtime/` | 本地 Spark 小程序清单校验、CSP、宿主分发与权限策略 |
| `src/crates/flint/channel-sync/` 与 `host-paths/` | 多 ACP 通道同步与受限宿主路径抽象 |
| `src/crates/interfaces/acp/` | `flint-daemon` 使用的 Agent Client Protocol（ACP）客户端 |
| `src/crates/{assembly,contracts,execution,services,adapters}/` | 共享领域契约、核心服务、Git/终端/SSH 集成与 AI 适配器 |
| `src/apps/desktop/` | 过渡期保留的遗留 Tauri v2 桌面壳（仅配合 `src/web-ui`） |
| `products/flint/` | Flint 产品身份与定制清单（`product.jsonc`） |
| `scripts/qa/` | 质量与红线检查脚本（`brand-scan.mjs`、`outbound-allowlist-check.mjs`、`outbound-hosts-check.mjs`、`electron-sandbox-verify.mjs`、`flint-gate.mjs`） |
| `docs/architecture/` | 架构设计文档，含 [FLINT_ARCHITECTURE.md](docs/architecture/FLINT_ARCHITECTURE.md) 与 [desktop-runtime.md](docs/architecture/desktop-runtime.md) |

---

## 3. 本地开发调试（双终端工作流）

在仓库根目录打开两个终端：终端 A 启动一个 Vite 开发服务器并保持运行，终端 B 启动 Electron 宿主。

### 新一代渲染器（`src/web-ui-next`）

```sh
# 终端 A
pnpm run dev:web-next
```

```sh
# 终端 B（根快捷命令会自动注入 FLINT_UI_NEXT=1 与 FLINT_UI_NEXT_URL=http://localhost:1423）
pnpm run electron:dev:next
```

*（等价显式启动命令：`pnpm exec cross-env FLINT_UI_NEXT_URL=http://localhost:1423 pnpm --dir src/apps/electron run dev --ui-next`。）*

### 默认渲染器（`src/web-ui`）

```sh
# 终端 A
pnpm run generate-version:dev
pnpm run dev:web
```

```sh
# 终端 B（地址与终端 A 中 Vite 输出的本地源保持一致）
pnpm exec cross-env FLINT_RENDERER_URL=http://localhost:1422 pnpm --dir src/apps/electron run dev --ui-legacy
```

### 运行注意事项

- **双轨解析优先级：** 启动参数 `--ui-next` / `--ui-legacy` > 环境变量 `FLINT_UI_NEXT` > 已保存偏好 `config/ui-track.json` > 默认 `web-ui`。
- **守护进程托管：** Electron 启动时会自动拉起 `flint-daemon --stdio`，**切勿手动额外启动第二个 daemon**。若使用自定义 Cargo 构建目录，请将 `FLINT_DAEMON_BIN` 指向编译好的 `flint-daemon` 可执行文件。
- **热更新范围：** 前端渲染器支持 Vite HMR；修改 `src/apps/electron/src/*.ts` 后需重新运行终端 B 命令；修改 Rust 代码后需重新 `cargo build --locked -p flint-daemon-rpc --bin flint-daemon` 并重启 Electron。
- **遗留 Tauri 调试：** 根目录 `pnpm run desktop:dev` 启动的是遗留 Tauri 壳而非 Electron，需先安装 [Tauri v2 系统依赖](https://v2.tauri.app/start/prerequisites/)。

---

## 4. 本地跑测与验证规范

请按实际改动范围运行精准测试；不要把仅通过类型检查当作端到端运行验证。

| 改动模块 | 推荐本地验证命令 |
| --- | --- |
| **`web-ui-next`** | `pnpm --dir src/web-ui-next run type-check`<br/>`pnpm --dir src/web-ui-next run lint`<br/>`pnpm --dir src/web-ui-next run test`<br/>`pnpm --dir src/web-ui-next run build` |
| **Electron 桌面壳** | `npm --prefix src/apps/electron run type-check`<br/>`npm --prefix src/apps/electron run build`<br/>`npm --prefix src/apps/electron test` *（Node 内置测试运行器）* |
| **Electron + Next 冒烟** | `pnpm run electron:smoke:next` *（构建 `web-ui-next` + Electron 并跑冒烟回归）* |
| **隔离沙箱 QA 套件** | `npm --prefix src/apps/electron run qa:sandbox` *（在临时隔离目录运行，绝不污染真实配置）* |
| **`flint-daemon`（Rust）** | `cargo check --locked -p flint-daemon-rpc --bin flint-daemon`<br/>`cargo test --locked -p flint-daemon-rpc` |
| **Flint 核心 crates（Rust）** | `cargo test --locked -p flint-kernel -p flint-harness -p flint-freehand -p flint-memory2 -p flint-items -p flint-super-agent -p flint-mcp-orchestration -p flint-spark-runtime -p flint-host-paths -p flint-channel-sync` |
| **ACP 客户端（Rust）** | `cargo test --locked -p openbitfun-acp --no-default-features --features client --lib` |
| **现役 `web-ui`** | `pnpm --dir src/web-ui run type-check`<br/>`pnpm --dir src/web-ui run test:run src/infrastructure/desktop-host/desktopHost.test.ts` *（省略路径则运行完整套件）* |
| **隐私、品牌与契约检查** | `pnpm run product:check`<br/>`node scripts/check-repo-hygiene.mjs`<br/>`node scripts/qa/outbound-allowlist-check.mjs`<br/>`node scripts/qa/brand-scan.mjs`<br/>`git diff --check` |
| **Git 对象体积门禁** | `node scripts/check-git-object-sizes.mjs --base origin/main --head HEAD` |

CI 通过 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)、[`.github/workflows/privacy.yml`](.github/workflows/privacy.yml) 与 [`.github/workflows/repository-size.yml`](.github/workflows/repository-size.yml) 持续守护上述每一层。

---

## 5. 代码规范与架构约束

请同时遵守 [AGENTS-CN.md](AGENTS-CN.md) 与就近模块的 `AGENTS.md`：

- **清晰的分层边界：** 操作系统与窗口管理留在 `src/apps/electron`，跨进程 DTO 显式定义在契约层，可复用业务与存储逻辑留在 Rust crates，避免在渲染层堆叠宿主逻辑。
- **`web-ui-next` 工程红线：** 禁止引入任何 `@tauri-apps/*` 依赖或 `.scss` 样式文件；颜色与表面统一消费 `--flint-*` / Tailwind v4 语义变量，禁止硬编码裸色值；重型能力（Monaco、xterm、Mermaid、PDF.js、ECharts、KaTeX）保持按需懒加载。
- **日志与国际化：** 诊断日志统一使用简洁清晰的英文；所有用户可见界面文案走 i18n 语料目录管理。
- **持久化兼容：** 保持现有持久化格式（Memory 2.0 Markdown 记录、会话树、用户配置）的向后兼容与崩溃恢复能力。

---

## 6. PR 提交流程与脱敏红线

1. **大改动先讨论：** 涉及跨模块重构、新交互形态或协议变更时，请先开 Issue 对齐设计方案。
2. **统一提交到 `main` 分支：** 保持每个 PR 目标单一、范围聚焦，避免混入无关改动。
3. **遵循 Conventional Commits 标题规范：** 例如 `feat(web-ui-next): ...`、`fix(daemon-rpc): ...`、`docs(architecture): ...`、`ci: ...`、`refactor(super-agent): ...`、`test(electron): ...`。
4. **完整填写 [PR 模板](.github/pull_request_template.md)：**
   - 写明实际运行的校验命令和结果，明确区分已测与跳过的场景。
   - 涉及可见 UI 改动时，附上**已脱敏**的前后对比截图或短录屏。
   - 如为 AI 辅助产出，请贡献者亲自审阅完整 diff 并说明测试覆盖范围。
5. **严格隐私与脱敏红线：**
   - 严禁提交密钥、Token、证书、SSH 别名、私有或内网主机名、真实私网/公网 IP、本地个人绝对路径、Memory 2.0 个人记录、临时提示词或构建产物。
   - 文档与测试示例统一使用仓库相对路径、`localhost` 或 RFC 5737 文档保留网段（`192.0.2.x`、`198.51.100.x`、`203.0.113.x`）。
   - 安全漏洞请通过 [SECURITY_CN.md](SECURITY_CN.md) 私下报告。
6. **大文件与许可证合规：**
   - `Repository Object Sizes` 会检查包括中间提交在内的所有 Git 对象，拒绝超过 **5 MiB** 的文件。
   - 新增依赖须兼容 [MIT 许可证](LICENSE)，必要时同步更新 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
