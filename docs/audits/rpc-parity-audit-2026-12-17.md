# RPC 全量双向对账 + Electron/Daemon 后台守护闭环审计报告（2026-12-17）

> 审计范围：`src/web-ui/src/**`（前端 API / Service / Adapter） × `src/apps/electron/src/**`（Electron main / preload 桥接层） × `src/crates/flint/daemon-rpc/src/**`（Standalone Rust Daemon JSON-RPC 2.0 路由器与后台守护） × `src/apps/desktop/src/**`（旧 Tauri 宿主对照基线）。
>
> 取证方式：内存内 Node 静态 AST/正则全量提取脚本 + 源码逐行复核 + Electron 轻量 `node:test` 验证（未运行本机重型 `cargo` / `tsc` / `vite` / `vitest`）。

---

## 1. 核心对账统计总览

| 维度 | 统计数量 | 覆盖 / 对齐结果 | 说明 |
| --- | ---: | --- | --- |
| `flint-daemon-rpc` 实际注册命令（含静态字面量与循环/别名注册） | **775** | 全量覆盖旧 Tauri 全部 `686` 个 `#[tauri::command]`（**0 缺失**） | 含 `filesystem` `routing.register`、`terminal` 别名循环、`spark_agent` `format!` 循环、`collab_bridge` 等 |
| `src/apps/electron/src/main.ts` 拦截命令（`tryHandleNativeHostCommand`） | **23**（主开关 `case`） | 其中 **16** 个（含合并条目共 **19** 个拦截命令，含 3 组配对/系列）为前端直接调用且同时在 daemon 有兜底注册 | 窗口/托盘/剪贴板/DevTools/防休眠/Explorer/Spark PiP |
| `src/web-ui/src/**` 全量调用命令（直接 `invoke`/`request` + `invokePrepared` + 域包装函数 + `COMMANDS` 常量表） | **655** | **628** 个精确命中 `daemon-rpc` / Electron（**95.9%**），剩余 **27** 个均为**显式退役并经能力协商门控**的 External Source 历史命令 | **0 个未受保护的孤儿 RPC** |
| `src/web-ui/src/**` 全量 `listen(...)` 宿主事件 | **90** | **80** 个在 `daemon-rpc` / Electron 直接触发，**10** 个为条件/平台/纯前端桥事件（详见第 3 节） | 无静默断链 P0 事件 |
| Daemon 侧 `host://*` 反向副作用事件 → Electron `handleHostEventSideEffects` | **7** 类 `host://*`（另含 `flint://spark-pip-changed`） | `host://app-update-apply` 原已消费；审计发现其余 **6** 类 `host://*`（`host://window-show` / `host://window-hide` / `host://prevent-sleep-changed` / `host://clipboard-write-image` / `host://devtools-open` / `host://devtools-close`）及 `flint://spark-pip-changed` 未消费 | **7/7 `host://*` + `flint://spark-pip-changed` 已 100% 闭环消费并补齐单测**（详见第 5 节） |
| `Deserialize` 请求体 / `Serialize` 返回体字段错配（camelCase vs snake_case & `{ request }` 包装） | 全量结构体扫描 | `daemon-rpc` 侧 **0** 处未拆包 `{ request }` 错配、**0** 处结构体大小写硬错配；发现 `flint_spark_pip_open` 双侧字段别名漂移与 Electron 拦截器持久化/相对路径漂移共 **3** 处 | **已修复 3/3 并双向对齐**（详见第 5 节） |
| 后台守护循环（Tauri → Electron/Daemon 迁移核查） | **9** 条后台循环 | `memory2_maintenance` 已完整迁移并接入；发现 **1** 处 P1 遗漏：Super-Agent **Track 2 L1→L2 记忆蒸馏**未在 daemon 周期循环中执行且未过滤 Chief 自身工作区 | **已修复并补齐端到端落盘单测**（详见第 4、5 节） |

---

## 2. RPC 双向对账明细

### 2.1 全量命令覆盖率与孤儿清单

- **`daemon-rpc` 注册命令**：775 个（覆盖旧 Tauri `src/apps/desktop/src/**` 全部 686 个 `#[tauri::command]`，缺口为 **0**）。
- **`web-ui` 调用命令**：655 个。
  - 直接/经 Electron 转发命中 `daemon-rpc`：**628** 个（100% 活跃业务命令命中）。
  - 未在 `daemon-rpc` 或 Electron 注册的 **27** 个命令：**全部属于已显式退役的 External Source / Removed External Session 服务**，前端已通过 `invokeExternalCatalogCommand` 做能力协商门控（Electron 本地先查询 `get_external_source_control_snapshot`，daemon 返回 `status: "unsupported", supportedCommands: []` 并抛出结构化 `ExternalSourceApiError('host_capability_unavailable')`，绝不会把孤儿 RPC 盲打到 daemon）：

| 类别 | 命令列表（共 27 个） | 来源文件 | 状态判定 |
| --- | --- | --- | --- |
| Retired External Source Discovery / Policy / Conflict / MCP Import（25 个） | `acknowledge_external_ecosystems_command`, `apply_external_mcp_import_command`, `apply_external_source_control_action_command`, `choose_external_mcp_conflict_command`, `choose_external_subagent_conflict_command`, `expand_external_prompt_command_command`, `get_external_ecosystem_awareness_command`, `get_external_source_discovery_snapshot`, `get_external_source_snapshot`, `get_native_prompt_command_conflicts_command`, `get_workspace_reference_snapshot`, `plan_external_mcp_import_command`, `reveal_external_source_location`, `set_external_mcp_server_decision_command`, `set_external_mcp_servers_enabled_command`, `set_external_source_conflict_choice_command`, `set_external_source_enabled_command`, `set_external_subagent_activation_command`, `set_external_subagent_model_binding_command`, `set_external_subagents_enabled_command`, `set_external_tool_conflict_choice_command`, `set_external_tool_target_decision_command`, `set_external_tool_targets_enabled_command`, `set_native_prompt_command_conflict_choice_command`, `update_external_integration_policy_command` | `src/web-ui/src/infrastructure/api/service-api/ExternalSourcesAPI.ts` | **有意退役（Capability-Gated）**；Electron 本地经 `get_external_source_control_snapshot`（`infra_ext.rs:8169`）协商拦截，仅远程旧 peer/server 若声明支持才下发 |
| Retired Removed External Session Recovery（2 个） | `list_removed_external_sessions`, `restore_removed_external_session` | `src/web-ui/src/infrastructure/api/service-api/ExternalSessionImportAPI.ts:15-35` | **有意退役（Capability-Gated）**；复用 `invokeExternalCatalogCommand` 门控 |

> 注：`src/web-ui/src/infrastructure/api/generated/remoteSurface.ts` 中另有旧版能力名/遗留 peer-only 命令名（如 `remote_connect_configure_bot`、`spark_pip_open`、`mark_miniapp_web_surface_ready`、`*_v1` feature flag），均为远端设备能力协商表（`REMOTE_CAPABILITIES` / `PEER_LOCAL_ONLY_COMMANDS`），前端并不直接 `invoke` 这些旧名（实际调用的均已升级为 `flint_spark_pip_*`、`flint_spark_bundle_*`、`flint_spark_surface_*`）。

### 2.2 Electron 拦截与 Daemon 双注册重叠表（23 个 `case` / 16 组前端双注册命令）

`src/apps/electron/src/main.ts` 的 `tryHandleNativeHostCommand` 共包含 **23** 个 `case` 分支（其中 `restart_app`、`set_main_window_fullscreen`、`get_main_window_state`、`startup_window_control` 等为 Electron 原生窗口/启动控制分支）；以下 16 组命令同时也在 `daemon-rpc` 保留了兜底注册（供无壳测试、远端/MCP/ProductControl 触发）：

| 命令 | Electron 拦截位置 | Daemon 注册位置 | 一致性核查结论 |
| --- | --- | --- | --- |
| `show_main_window` | `main.ts:1514` | `infra_ext.rs:9938`（emit `host://window-show`） | 原先 Electron 未监听 `host://window-show`，**已修复并补单测** |
| `hide_main_window_after_close_request` | `main.ts:1524` | `infra_ext.rs:9924`（emit `host://window-hide`） | 原先 Electron 未监听 `host://window-hide`，**已修复并补单测** |
| `minimize_to_tray` | `main.ts:1525` | `system.rs:1328`（emit `flint://window-minimize-to-tray`） | 一致 |
| `quit_app` | `main.ts:1530` | `system.rs:1333`（emit `flint://app-quit`） | 一致 |
| `toggle_main_window_fullscreen` | `main.ts:1540` | `system.rs:1263`（emit `flint://window-toggle-fullscreen`） | 一致 |
| `set_main_window_transient_geometry` | `main.ts:1610` | `system.rs:1244`（emit `flint://window-transient-geometry`） | 一致 |
| `set_tray_unread_count` | `main.ts:1618` | `system.rs:1220`（emit `flint://tray-unread-count`） | 一致 |
| `initialize_tray_after_startup` | `main.ts:1626` | `system.rs:1236`（emit `flint://tray-initialize`） | 一致 |
| `debug_devtools_available` | `main.ts:1633` | `infra_ext.rs:10064` | 一致 |
| `debug_open_devtools` | `main.ts:1637` | `infra_ext.rs:10088`（emit `host://devtools-open`） | 原先 Electron 未监听 `host://devtools-open`，**已修复并补单测** |
| `debug_close_devtools` | `main.ts:1645` | `infra_ext.rs:10099`（emit `host://devtools-close`） | 原先 Electron 未监听 `host://devtools-close`，**已修复并补单测** |
| `get_prevent_sleep_enabled` / `set_prevent_sleep_enabled` | `main.ts:1653-1673` | `infra_ext.rs:9884-9920`（写 `app.prevent_sleep` + emit `host://prevent-sleep-changed`） | **实锤 P1**：Electron 拦截 `set_prevent_sleep_enabled` 仅调 `powerSaveBlocker` 未持久化配置，重启丢失，且未消费 `host://prevent-sleep-changed`；**已修复并实现失败回滚与错误透传 + 单测** |
| `reveal_in_explorer` | `main.ts:1675-1699` | `infra_ext.rs:7188`（支持 `workspaceId`/`workspacePath` 解析相对路径） | **实锤 P1**：Electron 拦截时忽略 `workspaceId`/`workspacePath` 且未接受 `file_path`，传入相对路径+`workspaceId` 会误报 `Path does not exist`；**已修复并补单测** |
| `get_clipboard_image` / `write_clipboard_image` | `main.ts:1701-1730` | `infra_ext.rs:9997-10059`（emit `host://clipboard-write-image`） | 原先 Electron 未监听 `host://clipboard-write-image`，**已修复并补单测** |
| `flint_spark_pip_open` / `snap` / `close` | `main.ts:1732-1748` | `remote_spark_voice.rs:9870-9935`（emit `flint://spark-pip-changed`） | **实锤 P1 字段漂移 + 事件未消费**：`flint_spark_pip_open` 在 Electron 原先仅读 `req.appId`、daemon 原先缺少 `spark_id`，且 Electron 未消费 `flint://spark-pip-changed`；**已双向对齐 `appId`/`app_id`/`sparkId`/`spark_id` 并补齐 `flint://spark-pip-changed` 消费与单测** |

---

## 3. 事件总线双向对账明细

前端 `src/web-ui/src/**` 共注册 `listen` 事件 **90** 个：
- **80 个**已在 `daemon-rpc` 或 Electron `main.ts` 精确找到对应发射源（含 `agentic://*`、`flint-kernel://*`、`flint-memory2://updated`、`flint-super-agent://*`、`flint://daemon-status`、`config://changed`、`desktop-card://changed`、`terminal_*`、`spark-*`、`relay://*`、`mobile-gateway://*`、`collab://*` 等）。
- 其余 **10 个**非 `daemon-rpc`/Electron 字面量事件的逐项分类定性：

| 事件名 | 前端监听位置 | 定性分类 | 说明 |
| --- | --- | --- | --- |
| `host-catalog-changed` | `deviceWorkspaceCatalog.ts:676` | **远端 Peer Relay 流事件** | 由 `openbitfun-core`/`services-integrations` Relay 远端主机流（`host_stream.rs`）推送，本地 Electron 桌面不需自发 |
| `agentic://dialog-turn-recovered` | `AgentAPI.ts:1570` | **Legacy Core 投影事件（保留兼容）** | 定义于 `crates/contracts/events/src/frontend_projection.rs:333`，用于旧 Tauri/Peer 投影兼容；`daemon-rpc` 使用 `recover_interrupted_dialog_turn` 同步回复 + `agentic://dialog-turn-started` |
| `agentic://image-analysis-started` / `agentic://image-analysis-completed` | `AgentAPI.ts:1617,1621` | **Legacy Core 投影事件（保留兼容）** | 定义于 `frontend_projection.rs:61,74`，供远端 Peer/Dispatch 观测器兼容 |
| `agentic://open-built-in-browser` | `AgentAPI.ts:1613` | **Legacy 保留钩子** | 旧内置浏览器工具触发钩子，当前已迁移至 Fingerprint Browser / Slipwing 体系 |
| `desktop-control://open-session` | `DesktopExternalControlAPI.ts:26` | **仅旧 Tauri 完整 HTTP External Control** | `daemon-rpc/src/external_listener.rs:1-75` 明确注明独立监听仅暴露只读 `/v1/capabilities` 与 `/v1/workspaces`，不开放外部写/打开会话端点 |
| `window://fullscreen-chrome` / `window://resize-ended` | `fullscreenChrome.ts:27`, `windowResize.ts:12` | **仅旧 Tauri macOS 原生桥** | Electron 通过 `BrowserWindow` 标准事件驱动，无此自定义 macOS Tauri 事件 |
| `ide-control-event` | `IdeControlEventBus.ts:48` | **前端/Legacy IDE 桥** | 本地/旧 IDE 插件控制通道 |
| `figure-check` | `figureInspectionBridge.ts:7` | **开发/回归校验桥** | 仅 QA 图像巡检使用 |

---

## 4. Electron 替代 Tauri 后的后台守护任务核查

逐条比对 `src/apps/desktop/src/lib.rs`、`flint_super_agent_api.rs`、`flint_memory2_maintenance.rs` 与 `src/crates/flint/daemon-rpc/src/lib.rs`、`memory2_maintenance.rs`、`flint_native.rs`、`src/apps/electron/src/main.ts`：

| 后台守护任务 | 旧 Tauri 实现 | Daemon + Electron 现况 | 核查结论 |
| --- | --- | --- | --- |
| **Memory 2.0 后台蒸馏 + 6h 归并 + 空目录清理** | `desktop/src/api/flint_memory2_maintenance.rs`（3min 冷却蒸馏、6h 归并、清理空目录） | **已完整迁移至 `daemon-rpc/src/memory2_maintenance.rs`**（75s sweep 间隔调用 `flint_memory2::maintenance::run_digest_sweep` + 持久化 6h 时钟 `run_consolidation_if_due` + 6h `cleanup_empty_session_dirs`，发射 `flint-memory2://updated`）；`daemon-rpc/src/lib.rs:748-758` 门控 `FLINT_HOST_SHELL=electron` + `--memory2-maintenance`；`electron/src/main.ts:1248` 在非 smoke/sandbox/headless/test 交互桌面默认传 `['--stdio', '--memory2-maintenance']`，`daemonClient.ts:312` 注入 `FLINT_HOST_SHELL='electron'` | **闭环完整（PASS）** |
| **Super-Agent L1→L2 Track 2 记忆单向蒸馏 + Chief 过滤** | `desktop/src/api/flint_super_agent_api.rs:762-884`（启动及每 5 分钟执行 `sync_assistant_workspace_profile` **+** `distill_assistant_memory_entries`，且显式跳过 `DEFAULT_CHIEF_ID` 标签工作区） | `daemon-rpc/src/flint_native.rs:3921-4014` 的 `sync_super_agent_workspace_profiles` **原先只调了 `sync_assistant_workspace_profile`，完全漏掉了 `distill_assistant_memory_entries`（Track 2）且未过滤 Chief 自身工作区** | **实锤 P1 缺口 → 已修复（含大小写无关 Chief tag 过滤）并补端到端落盘单测** |
| **Super-Agent 启动孤儿对账 + 5min Chief 巡检** | `flint_super_agent_api.rs:890-983` | `lib.rs:638` → `flint_native.rs:4020` `start_super_agent_supervisor`（启动对账 + 每 5 分钟巡检 + shutdown 清理） | **闭环完整（PASS）** |
| **Cron & Automations 后台调度器** | `desktop/src/lib.rs:704-712` | `lib.rs:639` → `flint_native.rs:3878` `start_background_scheduler`（5s tick + wakeup + shutdown） | **闭环完整（PASS）** |
| **Orchestration MCP Loopback Server + Native Invoker** | `desktop/src/api/flint_api/mcp.rs` | `lib.rs:602-637` `before_ready` 挂载并在 `on_shutdown` 关闭 | **闭环完整（PASS）** |
| **Collab Room Runtime** | `desktop/src/lib.rs:643,843` | `lib.rs:542-558` `on_startup_with_router` 启动并在 `on_shutdown` 关闭 | **闭环完整（PASS）** |
| **Mobile Gateway** | — | `lib.rs:560-565` `on_startup_with_router` 启动并在 `on_shutdown` 关闭 | **闭环完整（PASS）** |
| **Remote Spark Voice & Relay Bridge** | `desktop/src/lib.rs:1141` | `lib.rs:641` `remote_spark_voice_store.start_with_events` 并在 `on_shutdown` 关闭 | **闭环完整（PASS）** |
| **External Control Listener 恢复** | `desktop/src/external_control` | `lib.rs:640` `infra_ext_store.restore_external_listener().await` 并在 `on_shutdown` 关闭 | **闭环完整（PASS）** |
| **Parent PID Watchdog** | Tauri 单进程 | `bin/flint-daemon.rs:183` `maybe_spawn_parent_pid_watchdog`（防 Electron 崩溃后孤儿 daemon 残留） | **闭环完整（PASS）** |

---

## 5. 本次实锤 P0/P1 修复清单

| 编号 | 严重度 | 位置 | 问题描述 | 修复方案 |
| --- | :---: | --- | --- | --- |
| **FIX-1** | **P1** | `src/crates/flint/daemon-rpc/src/flint_native.rs:3948-4010` | Daemon 侧 Super-Agent 周期同步 `sync_super_agent_workspace_profiles()` 遗漏了旧 Tauri 壳中的 **Track 2 L1→L2 记忆单向蒸馏**（`coord.memory().distill_assistant_memory_entries`），导致 Electron 模式下各 L1 助理写入的 Memory 2.0 条目永远不会周期沉淀到 Chief 全局时间线；同时未过滤 `DEFAULT_CHIEF_ID` 标签工作区，可能将 Chief 自身写进 L1 助理档案。 | 过滤 `tags` 含 `DEFAULT_CHIEF_ID`（`eq_ignore_ascii_case`）或 `assistant_id.eq_ignore_ascii_case(DEFAULT_CHIEF_ID)` 的工作区；对每个有效 L1 助理工作区在 profile 同步后调用 `coord.memory().distill_assistant_memory_entries(assistant_id, root_path)`（内置 watermark 幂等）并计入 `changed`；在 `flint_native.rs:12340-12497` 新增中性 ID 单元测试 `sync_super_agent_workspace_profiles_distills_l1_assistant_memory_and_skips_chief`，端到端断言 `flint_super_agent_list_timeline` 与 Chief `timeline.md` 落盘内容。 |
| **FIX-2** | **P1** | `src/apps/electron/src/main.ts:1657-1673` & `src/apps/electron/src/main.ts:1095-1100` | Electron 拦截 `set_prevent_sleep_enabled` 后仅切换内存 `powerSaveBlocker` 并直接返回，未持久化到 daemon `app.prevent_sleep`，导致重启后防休眠设置丢失；且 `handleHostEventSideEffects` 未处理 daemon 发射的 `host://prevent-sleep-changed`。 | 拦截记录旧态 `previousEnabled` 并执行本地 `powerSaveBlocker` 后，若 `daemon.isRunning()` 同步转发 `set_prevent_sleep_enabled` 落盘；若 daemon 持久化失败，立即回滚 `setPreventSleepActive(previousEnabled)` 并向上抛错（不吞错、内存状态与磁盘配置不分裂）；在 `handleHostEventSideEffects` 补齐 `host://prevent-sleep-changed` 副作用处理并补回滚与事件单测。 |
| **FIX-3** | **P1** | `src/apps/electron/src/main.ts:1675-1699` & `src/apps/electron/src/main.ts:1355` | Electron 拦截 `reveal_in_explorer` 时仅做本地 `fs.access(rawPath)`，忽略了 `workspaceId`/`workspacePath`（与 `WorkspaceAPI.ts:1134` 及 `infra_ext.rs:7194-7198` 契约错配），且 `extractPathArg` 未兼容 `file_path`。传入相对路径 + `workspaceId` 时必然报错 `Path does not exist`。 | 当路径为相对路径且携带 `workspaceId`/`workspace_id`/`workspacePath`/`workspace_path` 时返回 `{ handled: false }` 交由 daemon 按工作区解析并打开；`extractPathArg` 补齐 `file_path` 兼容；补齐 `main.test.ts` 单测验证。 |
| **FIX-4** | **P1/P2** | `src/apps/electron/src/main.ts:1073-1139` | `daemon-rpc/src/infra_ext.rs` 共发射 7 类 `host://*` 事件（`host://app-update-apply`、`host://window-show`、`host://window-hide`、`host://prevent-sleep-changed`、`host://clipboard-write-image`、`host://devtools-open`、`host://devtools-close`），`remote_spark_voice.rs:9898,9918,9932` 发射 `flint://spark-pip-changed`；原先 Electron `handleHostEventSideEffects` 仅处理了 `host://app-update-apply`，其余 6 类 `host://*` 与 `flint://spark-pip-changed` 在无 UI 拦截或远端/MCP 触发时被静默丢弃。 | 在 `handleHostEventSideEffects` 完整接住全部 7 类 `host://*` 事件及 `flint://spark-pip-changed`（复用 `openSparkPipWindowFromRecord` 与 `closeWindowByLabel`），在 `main.test.ts:1082-1190` 逐项断言验证，与 daemon 事件契约 1:1 闭环。 |
| **FIX-5** | **P1** | `src/apps/electron/src/main.ts:1027-1071,1732-1736` & `src/crates/flint/daemon-rpc/src/remote_spark_voice.rs:9874-9875` | `flint_spark_pip_open` 双侧字段别名漂移：Electron 原先仅读 `req.appId`，daemon 原先仅接 `appId`/`app_id`/`sparkId` 漏掉 `spark_id`。 | Electron（`openSparkPipWindowFromRecord`）与 daemon（`remote_spark_voice.rs:9875`）双向完全对称支持 `appId` / `app_id` / `sparkId` / `spark_id`。 |

---

## 6. 验证与交付状态

- **Electron 单元测试**（轻量 Node 原生 runner，非重型构建）：
  - `node --test --experimental-test-module-mocks src/apps/electron/src/main.test.ts src/apps/electron/src/preload.test.ts src/apps/electron/src/daemonClient.test.ts`：**45 passed, 0 failed, 1 skipped**（覆盖全部 6 类新增 `host://*`、`flint://spark-pip-changed`、`set_prevent_sleep_enabled` 失败回滚与错误透传、`reveal_in_explorer` 回归用例）。
- **Rust 单元测试**（待 Chief 在 `gpu05` 统一跑 `cargo test -p flint-daemon-rpc`）：
  - 新增 `flint_native::tests::sync_super_agent_workspace_profiles_distills_l1_assistant_memory_and_skips_chief`（纯中性测试 ID `"assistant-test-01"`，断言 `flint_super_agent_list_timeline` 与 `timeline.md` 落盘内容，并验证大写 Chief tag 跳过）。
- **路径围栏与格式校验**：仅修改允许围栏内 5 个文件（`docs/audits/rpc-parity-audit-2026-12-17.md`、`src/apps/electron/src/main.ts`、`src/apps/electron/src/main.test.ts`、`src/crates/flint/daemon-rpc/src/flint_native.rs`、`src/crates/flint/daemon-rpc/src/remote_spark_voice.rs`），`git diff --check` 退出码 0，未触碰任何禁止路径。
