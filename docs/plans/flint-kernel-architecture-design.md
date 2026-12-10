# Flint 自研内核 `flint-kernel` & 多模式 Harness 架构设计方案

> **迁移设计，不是当前 crate 清单。** [daemon 的依赖清单](../../src/crates/flint/daemon-rpc/Cargo.toml)已同时引用 `flint-kernel`、`flint-harness` 和部分 `openbitfun-*` crate。下文的规模估算与旧引擎拆除目标不是完成记录；宿主接线见[桌面运行时](../architecture/desktop-runtime.md)。

> **定位**：以纯 Rust 吸收 **Pi** 微内核原语与 **DeepSeek Harness (`dsh`)** 多模式插件哲学，基于现有零依赖自研底座 `src/crates/flint/freehand` 提纯共享物理内核 `flint-kernel`，并在其上构建可插拔的 `flint-harness` 模式矩阵，采用绞杀者模式分阶段彻底替换旧 `openbitfun` 内置执行引擎。

---

## 1. 背景与现状量化基线

完成前期大瘦身后，仓库已形成清晰的双层结构：**8 个零 `openbitfun-*` 依赖的 Flint 原生 crate** 与 **仍重度耦合的旧内置引擎底座**并存：

| 层次 | 现有路径 | 规模（Rust 源码） | 现状与痛点 |
| :--- | :--- | ---: | :--- |
| 旧引擎核心 | `src/crates/assembly/core/src/agentic/*` | 388 文件 / **239,700 行** | 工具（92k）、协调器（41k）、执行循环（40k）、会话（28k）高度缠绕，多模式硬编码在单体循环内 |
| 旧执行子仓 | `src/crates/execution/*`（8 crates） | 217 文件 / **106,284 行** | `agent-runtime`、`tool-execution`、`tool-contracts`、`agent-stream` 层级过深，改动牵一发而动全身 |
| 旧模型适配 | `src/crates/adapters/ai-adapters` | 101 文件 / **55,712 行** | 中间 `Message` 来回往返转换，易损推理签名与 Prompt Cache 前缀 |
| **Flint 自研原生底座** | `src/crates/flint/*`（8 crates） | **64,609 行**（其中 `freehand` 21 文件 / **17,227 行**） | **零 `openbitfun-*` 依赖**，已具备完整生产级 Wire Provider、缓存监控、原子日志、进程树控制与崩溃恢复 |

**改造目标**：
1. 用约 **1.5–2 万行**高内聚纯 Rust 代码（`flint-kernel` + `flint-harness`）接管内置引擎全部能力，最终安全卸载 **~39 万行**旧引擎代码。
2. 保持 `src/crates/flint/*` 对 `openbitfun-*` **零依赖**，既直连当前 Flint Desktop，也可无缝迁移至未来独立壳（Ember / CLI / Headless Daemon）。
3. 将「物理内核」与「Harness 模式」彻底解耦，让新增一个模式/专职内核只需组合配置与扩展插件，不再触碰底层执行循环。

---

## 2. 核心设计哲学：三家所长的正交融合

1. **Freehand 的物理与缓存纪律（底线不可破）**
   - **原生 Wire 格式直存**：直接保存各 Provider 原生 JSON 项，杜绝经由有损中间结构体往返转换导致 `reasoning_content`、`encrypted_content`、`thoughtSignature` 丢失或破坏缓存前缀。
   - **Prompt Cache 一等公民**：系统提示词与常驻工具 Schema 跨轮次字节级稳定；人设、技能、记忆召回、MCP 目录与运行态提示通过首轮前缀或追加边界注入；保留 `CacheBreak` 自动告警与 `CallTrace` 离线无损抓包。
   - **崩溃安全批次检查点**：保留 `ToolBatchCheckpoint`，中断恢复时保留已完成工具结果，绝不自动重跑带副作用的写操作。

2. **Pi（`pi-agent-core`）的极简微内核原语**
   - **三层严格分离**：`Wire/Provider 层` → `无提示词偏见的物理内核` → `上层 Harness 装配层`。
   - **树形会话（`SessionTree` JSONL DAG）**：每条记录带 `(id, parent_id)`，天然支持回溯分叉、`/tree` 切分支、分支摘要（`BranchSummary`）与无损重做。
   - **双路中段输入队列**：区分 **Steering（插话纠偏）** 与 **Follow-up（排队列续接）**。
   - **两段式上下文管线**：`transform_context`（逻辑裁剪/记忆注入/可引导压缩）与 `encode_wire`（缓存点与字节序列化）显式分离。

3. **DeepSeek Harness（`dsh` / Cordis）的可逆插件与多模式 Preset**
   - **模式即 Preset（插件组合配方）**：切换 `standard` / `freehand` / `code (PTC)` / `verify` / `research` / `creator` 不换底层引擎，仅在会话内热装配对应 `HarnessPreset`。
   - **作用域可逆注册（`ExtensionScope`）**：每个扩展注册的工具、Hook、提示词片段与监听器都绑定在作用域下；卸载扩展或热切模式时自动回滚清理，不留脏状态。

---

## 3. 目标目录规划（均位于 `src/crates/flint/`，零 `openbitfun-*` 依赖）

| Crate | 定位 | 预计规模 | 关键职责 |
| :--- | :--- | ---: | :--- |
| **`flint-kernel`**（新建） | 共享物理微内核 | ~8–10k 行 | 4 大原生 Wire Provider、AgentLoop 状态机、树形 JSONL 会话、双队列、安全 Compaction、Tool/Extension Trait、5 大 Host Ports、CallTrace/Pricing/ImageBudget/CacheBreak |
| **`flint-harness`**（新建） | Harness 模式矩阵与工具扩展层 | ~6–8k 行 | 6 大内置 Preset、8 组子代理 Preset、原生工具集（含 PTC `RunCode`）、直连 `memory2`/`spark-runtime`/`super-agent`/`mcp` 扩展、模型家族微调配方 |
| **`flint-freehand`**（瘦身重构） | 独立 CLI + ACP 适配壳 | ~1.5k 行 | 保留 `flint-freehand` 二进制与 `FreehandAcpServer`，底层执行 100% 委托给 `flint-kernel` + `HarnessPreset::freehand()` |
| `desktop/src/kernel_host/`（新建） | 桌面端 Host Port 适配器 | ~1.5k 行 | 将 `ConfigService`、`WorkspaceService` + `SSHConnectionManager`、`TurnCheckpointService`、`EventQueue`、`PermissionRequestManager` 接到 `flint-kernel::ports` |

---

## 4. 已拍板核心架构决策（2026-12-07 定稿）

1. **决策 A —— 定稿 A1：`code`（PTC）模式采用内嵌 `rquickjs` + `oxc`**
   - 复用仓库既有 `rquickjs 0.9.0` 与 `oxc 0.138.0`（零新增交叉编译风险与外部 Node/Bun 依赖）。
   - 执行链路：TypeScript 源码经 `oxc` 去类型 → `rquickjs` 默认封闭沙箱（设内存/栈/指令超时熔断）执行 → `await tools.*` 全部重入标准 `PermissionPort` 与 `CheckpointPort`。

2. **决策 B —— 定稿 B1：UI 采用双层「Flint 内核 + 二级 Preset 模式」**
   - 顶层引擎收敛为 `Flint`（自研内核）与外部 ACP 引擎并列，发首条消息后仅锁定顶层引擎。
   - 选中 `Flint` 后通过二级选择器切换 Preset（`Standard` / `Freehand` / `Code (PTC)` / `Verify` / `Research` / `Creator` / 自定义），支持**同会话内基于 `ExtensionScope` 无缝热切换模式**；助理卡片与 `harnessBadge.ts` 保留 `Freehand` 快捷预设与徽章兼容。

3. **决策 C —— 定稿 C1：新会话 `SessionTree` + 老会话只读浏览与续聊懒导入**
   - 新会话统一以追加写树形 JSONL（`session.jsonl`）落盘，同时保存 Provider 原生 Wire 载荷与 UI 展示索引；`freehand` Preset 额外维持双向 `transcript.json` 文件投影。
   - 老 `openbitfun` 会话文件保持只读不改写；仅当用户向老会话发出新消息时，一次性按需导入为新的 `session.jsonl` 初始链（头部记录 `imported_from_legacy_id`，原文件不覆盖删除）。Phase 5 拆除旧持久化层时仅留 ~300 行纯只读反序列化器。

---

## 5. 六阶段绞杀者迁移路线图

- **Phase 0（底座抽离，1–2 周）**：从 `flint-freehand` 提纯 `flint-kernel`（补齐 `GeminiNative` 原生 Wire 协议、落地 `SessionTree`、Steering/Follow-up 双队列、`KernelTool`、`ExtensionRuntime` 与 5 大 Host Ports）+ 建 `flint-harness` 落地首个 Preset `freehand` + 瘦身 `flint-freehand` 为薄 CLI/ACP 壳。
- **Phase 1（桌面直连 + `standard` 核心工具集，2 周）**：基于 `WorkspacePort` 落地全套本地/SSH 工程工具 + Deferred 延迟加载 + `DesktopKernelHost` + `SessionEngineRouter` 灰度开关。
- **Phase 2（Flint 原生扩展与子代理全接通，1.5–2 周）**：进程内直连 `SparkExtension`、`Memory2Extension`、`SuperAgentExtension`、`SkillsExtension`、`McpExtension`、`SubagentExtension`（8 大内置子代理收敛为轻量 Preset）。
- **Phase 3（多模式 Harness 矩阵 + 树形分支 UI，1.5–2 周）**：上线 `code (PTC)`、`verify`、`research`、`creator` Preset 与前端 Preset 切换器 / 分支管理；将 `Freehand` 收编为内置直连 Preset。
- **Phase 4（默认切换与对比压测，1 周）**：默认 `Standard` 切至 `flint-kernel`，补齐老会话只读查看与懒导入，完成缓存/TTFT/稳定性压测。
- **Phase 5（彻底卸甲，1 周）**：辅助调用切至 `flint-kernel::providers`，物理拆除 ~390k 行旧 `agentic/*`、`execution/*`、`ai-adapters` 并全量 CI 绿灯收官。
