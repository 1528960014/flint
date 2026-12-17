# P0 并发车道 29B 审计与根治报告：点击助理对话内存拉满、卡死与点击失灵

- 日期：2026-12-17
- 审计对象：高历史体量助理工作区（`<assistant_workspace_id>`，Standard 引擎）切换、会话恢复、虚拟列表与 KeepAlive 渲染全链路
- 范围：前端 `flow_chat` / `scenes/session` / `NavPanel` / `app/services` 围栏内取证、根治修复、防回归单测与零耦合诊断埋点

---

## 一、真机只读取证结论（脱敏）

对目标助理工作区（`<workspace_project_dir>/sessions`）执行只读统计（不读取凭证、不输出真实聊天内容）：

| 维度 | 实测数据 | 风险评估 |
| --- | --- | --- |
| 会话目录条目数 | 2,462 条（`index.json` 索引 1,071 个会话：904 active + 167 archived） | **极高**：若触发全量扫描或无上限分页遍历，将造成严重 IPC / 状态风暴 |
| 历史 Turn 文件总数 | 13,397 个 `turn-*.json` | **极高** |
| 会话 Turn 磁盘总占用 | **4,138.49 MB（~4.14 GB）** | **极高**：超过 1MB 的会话 519 个，超过 10MB 的会话 96 个 |
| 单会话最大磁盘占用 | **305.02 MB**（54 turns，`<session_a>`）；次大 106.71 MB（125 turns） | **致命**：单次整会话/多轮无裁剪加载可直接打爆 V8 堆 |
| 单 Turn 文件最大占用 | **97.10 MB**（`<session_a>/turns/turn-0032.json`，77 rounds / 77 tool calls，其中 `toolResult` 合计 96.86 MB，单次 `view_image` 结果 **11.36 MB**）；另有多条 delegation 单 Turn 达 **83.61 MB**（495 tool calls，53.10 MB `toolResult`） | **致命**：即便后端仅返回 1 个 tail turn，直接灌入前端状态仍可达数十 MB |
| 最近活跃会话构成 | 最近 71 个活跃会话全部为 `Standard` / `code` / `verify` / `research` 模式，**首个 `Claw` 模式会话位于第 72 位（0-based index = 71）** | **高危触发器**：触发 `FlowChatManager.initializeWorkspace` 的 `preferredMode='Claw'` 顺序翻页爬虫 |
| 最近活跃 delegation 会话 | 最新活跃会话 `<session_latest>` 单 Turn 含 20 rounds / 42 tools / 880 KB `toolResult`；近期另有单 Turn 含 86–91 rounds / 171–245 tools / 1.66 MB 的会话 | **高危**：单轮展开海量 tool card 与同步状态投影开销极大 |
| 工作区目录 Git 形态 | `<workspace>` 根目录存在 `.git` 且顶层 92 项（含大型临时/构建目录） | **高危**：助理行激活时触发被动 Git 状态刷新会扫描海量未跟踪文件 |

---

## 二、精确根因定位（`file:line`）

### 根因 1：`FlowChatManager.initializeWorkspace` 在点击助理时触发 `preferredMode='Claw'` 无上限顺序翻页风暴
- **位置**：`src/web-ui/src/flow_chat/services/FlowChatManager.ts`（原 270–313 行）
- **机制**：
  1. 点击助理行时，`WorkspaceItem` -> `openLatestAssistantSession` -> `openMainSession` -> `activateWorkspace` 激活助理工作区。
  2. `AppLayout` 响应工作区切换调用 `flowChatManager.initialize(workspace, 'Claw')`。
  3. 尽管 `openLatestAssistantSession` 已经持有了 `beginMainSessionActivationIntent`（说明显式打开将接管会话选择），`initializeWorkspace` 却在检查 `hasPendingMainSessionActivation` **之前**执行了 `while (nextCursor)` 循环，按每次 5 条向后端反复请求 `list_persisted_sessions_page`，试图找到一条 `mode === 'Claw'` 的会话。
  4. 目标助理工作区最新 71 个会话全部为 `Standard` / `code` / `verify`，导致每次点击助理触发 **15+ 轮串行 IPC + 全量元数据入库**（最坏无 `Claw` 会话时会扫穿全部 904 条会话、180+ 次 IPC），最终结果在 304 行被直接丢弃！

### 根因 2：恢复固定标签页 / 历史会话时触发全量 `initializeFromDisk`（一次性拉入全部 904 条会话与状态机）
- **位置**：`src/web-ui/src/app/services/sessionSceneLifecycle.ts`（原 96–108 行）
- **机制**：
  - 当激活一个尚未在内存中的会话标签页时，直接调用 `flowChatStore.initializeFromDisk(wsId, 'pinned-tab-activate')`，走无分页的 `list_persisted_sessions` 接口，一次性把目标工作区 1,071 条元数据（904 条 active）全部反序列化、创建 904 个 `stateMachineManager` 实例并写入 `FlowChatStore.sessions`。

### 根因 3：历史 Turn 还原无载荷上限，数十 MB `toolResult` / Base64 图像数据直接灌入前端状态树
- **位置**：`src/web-ui/src/flow_chat/store/streaming/dialogTurnConversion.ts`（原 174–217 行）
- **机制**：
  - `convertPersistedTurnsToDialogTurns` 将后端返回的 `tool.toolCall` 与 `tool.toolResult` 原样塞入 `DialogTurn` / `ModelRound` / Zustand `ModernFlowChatStore`。
  - 真机实测单个历史 Turn 磁盘体积高达 **97.10 MB**（单次 `view_image` 工具返回 11.36 MB，单次 delegation `RunCode` 累计 53.10 MB）。前端反序列化 + 克隆 + 投影 + DOM/文本测量瞬间打满 V8 堆内存并锁死主线程。

### 根因 4：助理行切换触发被动 `useGitBasicInfo` 刷新，扫描含数百 MB 临时文件的 `.git` 工作区
- **位置**：`src/web-ui/src/app/components/NavPanel/sections/workspaces/workspaceGitRefreshOptions.ts`（原 12–24 行）及 `WorkspaceItem.tsx`（原 180 行）
- **机制**：
  - `WorkspaceItem` 对所有工作区无差别挂载 `useGitBasicInfo({ workspaceId: workspace.id }, options)` 且 `refreshOnActive: true`。
  - 助理工作区界面不展示 Git 分支徽章，但目标助理工作区含 `.git` 与数百 MB 临时/构建产物目录；每次切到助理即触发 `git status`/基础信息扫描，阻塞后端线程池与前端 IPC 通道。

### 根因 5：`openLatestAssistantSession` 顺序翻页缺少硬上限与游标防死循环保护
- **位置**：`src/web-ui/src/app/components/NavPanel/sections/workspaces/openLatestAssistantSession.ts`（原 153–171 行）
- **机制**：
  - 无默认偏好时按 `limit = 1` 逐页循环 `do { ... } while (cursor)`，若遇到连续孤儿子会话或后端重复游标，缺乏页数上限与 `visitedCursors` 保护，将退化为数百次串行 IPC 或无限循环。

### 根因 6：虚拟列表缺少全局测量风暴熔断 + `HistorySessionLoadingBoundary` / `KeepAliveFlowChatHost` 激活态点击失灵隐患
- **位置**：
  - `src/web-ui/src/flow_chat/components/modern/useFlowChatVirtualizer.ts`（原 1010–1047 行）
  - `src/web-ui/src/flow_chat/components/modern/HistorySessionLoadingBoundary.tsx`（原 52–86 行）
  - `src/web-ui/src/app/scenes/session/KeepAliveFlowChatHost.tsx`（原 195–200 行）
- **机制**：
  1. `useFlowChatVirtualizer` 原有单行亚像素防抖（`stabilizeMeasuredRowHeight`），但缺少**跨行全局 1 秒测量风暴熔断**：若多个大型 tool card / markdown 块形成级联重排，1 秒内触发 >60 次非零增量重测，会持续克隆 `itemSizeCache` 并触发 React 提交风暴，彻底饿死点击事件循环。
  2. `HistorySessionLoadingBoundary` 依赖 `data-open-viewport-settled` 从 `'false'` 变为 `'true'` 才会撤除遮罩（遮罩开启时 `ModernFlowChatContainer` 的 `onClickCapture`/`onMouseDownCapture`/`onPointerDownCapture` 会调用 `preventDefault()` + `stopPropagation()` 拦截**全部点击**）。当从设置/其他场景切回或主线程高负载导致 settle 异常未触发时，遮罩永不释放，表现为「页面还在但所有点击完全没反应」。
  3. `KeepAliveFlowChatHost` 在 `slotActive` 切换时仅写 `element.inert = !slotActive`，未显式 `removeAttribute('inert')` 自愈，亦缺少激活态诊断记录。

---

## 三、根治修复明细

1. **终止无意义的 `preferredMode` 翻页风暴**（`src/web-ui/src/flow_chat/services/FlowChatManager.ts`）
   - 将 `hasPendingMainSessionActivation` / `selectsDeviceSession` 短路判断前移至 `preferredMode` 翻页循环**之前**，点击助理时直接零翻页返回。
   - 对非显式激活场景的 `preferredMode` 扫描增加硬上限 `MAX_PREFERRED_MODE_SCAN_PAGES = 4`（每页 10 条）与 `visitedCursors` 去重，达到上限记录 `workspace_initialize_preferred_mode_scan_capped`。
2. **固定标签页恢复改用单条按需加载**（`src/web-ui/src/app/services/sessionSceneLifecycle.ts`）
   - 激活未入内存的会话标签页时，优先调用 `flowChatStore.ensurePersistedSessionMetadata(sessionId, workspaceId)` 精准拉取单条元数据，仅在失败兜底时才回退 `initializeFromDisk` 并打点 `pinned_tab_metadata_fallback_full_scan`。
3. **历史 Tool 载荷 UI 内存硬护栏**（`src/web-ui/src/flow_chat/store/streaming/dialogTurnConversion.ts`）
   - 新增 `sanitizePersistedToolPayload`（仅作用于已落盘历史 turn，不触碰实时流式 turn，不修改磁盘文件）：
     - 内联 `data:image/*` / `data:application/*` / 大段纯 Base64 字符串超过 64 KB 自动替换为轻量占位说明；
     - 任意历史 `toolCall` / `toolResult` 字符串超过 128 KB 保留首 64 KB + 尾 16 KB，省略中间巨型内容；
     - 触发裁剪时通过零耦合诊断桥上报 `persisted_tool_payload_sanitized`（裁剪 >= 512 KB 时同步 `console.warn`）。
4. **助理工作区彻底禁用被动 Git 扫描**（`src/web-ui/src/app/components/NavPanel/sections/workspaces/workspaceGitRefreshOptions.ts` + `WorkspaceItem.tsx`）
   - `WorkspaceKind.Assistant` 返回 `{ isActive: false, refreshOnMount: false, refreshOnActive: false, ... }`，且在 `WorkspaceItem` 传空 `workspaceId` 彻底短路 Git 订阅与刷新。
5. **助理最新会话翻页上限与防死循环**（`src/web-ui/src/app/components/NavPanel/sections/workspaces/openLatestAssistantSession.ts`）
   - 顺序翻页增加 `MAX_ASSISTANT_LATEST_SCAN_PAGES = 12` 与 `visitedCursors` 防循环保护，触发上限上报 `assistant_open_latest_scan_capped`。
6. **虚拟列表测量风暴熔断器**（`src/web-ui/src/flow_chat/components/modern/useFlowChatVirtualizer.ts`）
   - 新增 `evaluateMeasureStormGuard`：1 秒窗口内已缓存行的有意义重测次数超过 60 次立即熔断 500 ms，冻结本轮重测直接返回缓存高度，并强制上报 `virtual_list_measure_storm` + `console.warn`。
7. **Loading 遮罩点击锁死兜底自愈 + KeepAlive 激活自愈**（`HistorySessionLoadingBoundary.tsx`、`KeepAliveFlowChatHost.tsx`）
   - `HistorySessionLoadingBoundary` 新增 `HISTORY_LOADING_BOUNDARY_FAILSAFE_MS = 3500` 看门狗，若 `data-open-viewport-settled` 异常未翻转，超时强制释放遮罩解锁全部点击事件，并上报 `history_loading_boundary_failsafe_release`。
   - `KeepAliveFlowChatHost` 在 `slotActive === true` 时显式 `element.removeAttribute('inert')` 自愈，并记录 `keep_alive_slot_activation`。

---

## 四、零耦合诊断埋点清单

新增 `src/web-ui/src/flow_chat/services/flowChatDiagnosticsBridge.ts`，仅通过可选全局句柄 `globalThis.__flintDiagnostics?.record?.('flow_chat', event, payload)` 上报（零 import `shared/diagnostics/`），统一附带 `durationMs`、`memoryDeltaMb`（基于 `performance.memory.usedJSHeapSize`）、`heapUsedMb`；当 `durationMs > 150` 或 `memoryDeltaMb > 50` 或 `forceWarn === true` 时同步输出 `console.warn`。

| 事件名 | 埋点位置 | 关键字段 |
| --- | --- | --- |
| `assistant_open_latest_start` / `_end` / `_cancelled` | `openLatestAssistantSession.ts` | `workspaceId`, `ephemeral`, `sessionId`, `source`, `scannedPages`, `durationMs`, `memoryDeltaMb` |
| `assistant_open_latest_scan_capped` | `openLatestAssistantSession.ts` | `workspaceId`, `scannedPages`, `reason`（`forceWarn`） |
| `workspace_initialize_start` / `_end` | `FlowChatManager.ts` | `workspaceId`, `preferredMode`, `skippedAutoSelect`, `totalTopLevelCount`, `durationMs`, `memoryDeltaMb` |
| `workspace_initialize_preferred_mode_scan_capped` | `FlowChatManager.ts` | `workspaceId`, `preferredMode`, `scannedPages`, `totalTopLevelCount` |
| `session_activate_start` / `_activated` / `_cancelled` / `_failed` | `sessionActivation.ts` | `sessionId`, `workspaceId`, `turnCount`, `historyState`, `durationMs`, `memoryDeltaMb` |
| `pinned_tab_metadata_fallback_full_scan` | `sessionSceneLifecycle.ts` | `workspaceId`, `sessionId` |
| `session_metadata_page_loaded` | `FlowChatStore.ts` | `workspaceId`, `source`, `limit`, `sessionCount`, `totalTopLevelCount`, `hasMore`, `durationMs`, `memoryDeltaMb` |
| `session_history_hydrated` | `FlowChatStore.ts` | `sessionId`, `remote`, `turnCount`, `totalTurnCount`, `isPartial`, `estimatedBytes`, `durationMs`, `memoryDeltaMb` |
| `persisted_tool_payload_sanitized` | `dialogTurnConversion.ts` | `turnCount`, `truncatedFields`, `strippedKB` |
| `timeline_projection_built` | `timeline/document.ts` | `sessionId`, `sourceCount`, `rowCount`, `durationMs`, `memoryDeltaMb`（>=20ms / >=10MB / >=200 rows 时触发） |
| `virtual_list_measure_storm` | `useFlowChatVirtualizer.ts` | `itemCount`, `deltaCountInWindow`, `tripCount`, `lastItemKey`, `cachedHeightPx`, `rawHeightPx`（`forceWarn`） |
| `history_loading_boundary_failsafe_release` | `HistorySessionLoadingBoundary.tsx` | `identity`, `hasTranscript`, `failsafeMs`（`forceWarn`） |
| `keep_alive_slot_activation` | `KeepAliveFlowChatHost.tsx` | `sessionId`, `surfaceId`, `isActive`, `isSceneActive`, `slotActive` |

---

## 五、防回归单测清单（待同步远端构建机统一执行）

- `src/web-ui/src/flow_chat/services/flowChatDiagnosticsBridge.test.ts`（新建）：验证零耦合全局句柄调用、缺失句柄安全降级、>150ms / >50MB `console.warn` 告警、`startFlowChatDiagnosticSpan` 完整生命周期。
- `src/web-ui/src/flow_chat/services/FlowChatManager.test.ts`：新增显式本地激活时跳过 `preferredMode` 翻页爬虫，以及非匹配工作区翻页次数上限（<=5 页）单测。
- `src/web-ui/src/app/components/NavPanel/sections/workspaces/openLatestAssistantSession.test.ts`：新增连续孤儿子会话翻页硬上限（<=12 页）防死循环单测。
- `src/web-ui/src/app/components/NavPanel/sections/workspaces/workspaceGitRefreshOptions.test.ts`：新增助理工作区彻底禁用被动 Git 刷新单测。
- `src/web-ui/src/flow_chat/store/streaming/streamingModules.test.ts`：新增巨型历史 `toolResult` 与内联 Base64 载荷截断护栏单测。
- `src/web-ui/src/flow_chat/components/modern/useFlowChatVirtualizer.measurement.test.tsx`：新增 1 秒内 >60 次有意义重测触发 `virtual_list_measure_storm` 熔断及冷却期恢复单测。
- `src/web-ui/src/flow_chat/components/modern/HistorySessionLoadingBoundary.test.tsx`：新增 `data-open-viewport-settled` 卡死时 3.5s 看门狗兜底释放遮罩单测。
