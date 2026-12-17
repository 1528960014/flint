# Wave 4 · 车道 20：核心高危链路真集成测试护城河审计（2026-12-17）

本审计记录 Wave 4 车道 20 新建的 5 个核心回归测试文件（4 前端 + 1 Rust），全程遵循**零生产源码改动**与**严禁本机编译/测试**红线；所有测试交付后统一由 Chief 上 `gpu05` 实跑验收。

---

## 一、交付清单与边界核验

| # | 测试文件 | 覆盖域 | 生产代码改动 |
| --- | --- | --- | --- |
| 1 | `src/web-ui/src/flow_chat/components/__tests__/ChatInput.regression.test.tsx` | Composer 大文本粘贴、斜杠命令面板与键盘导航、提交/恢复边界、快捷键与 IME 防误触 | 0 |
| 2 | `src/web-ui/src/app/scenes/collab-room/__tests__/CollabRoomStateMachine.test.ts` | Collab Room 时间规范化、身份 `isSelf` 严格人类判定、双 Dot 提及路由、重连与去重收敛、零 `\u00b7` 字面回归 | 0 |
| 3 | `src/web-ui/src/app/scenes/super-agent/__tests__/SuperAgentApprovalFlow.test.tsx` | Super Agent 任务有效态推导、同构批量审批门控、审批 Dock 优先级、Store 审批收敛与失败错误态 | 0 |
| 4 | `src/web-ui/src/app/scenes/settings/__tests__/SettingsHotReload.test.tsx` | 设置热重载广播、写盘失败回滚与提示、未保存草稿拦截与保存失败驻留、模态 Esc 与焦点恢复 | 0 |
| 5 | `src/crates/flint/daemon-rpc/tests/rpc_error_concurrency_regression.rs` | Daemon JSON-RPC 2.0 未知方法/非法入参结构化错误拦截、损坏配置文件防覆盖与修复恢复、并发读写隔离不死锁、NDJSON 线协议标准错误码 | 0 |

---

## 二、逐项回归点、源码映射与静态签名核对

### 1. `ChatInput.regression.test.tsx`

- **环境确定性（同步 rAF stub & 零废弃 API）**：
  - `beforeEach` 参照 `src/web-ui/src/flow_chat/components/RichTextInput.test.tsx:83-89` 同步 stub `globalThis` 与 `window` 的 `requestAnimationFrame` / `cancelAnimationFrame`（`afterEach` 完整恢复并 `unstubAllGlobals`），确保 `RichTextInput` 的 `detectActiveTrigger()` 与 `handlePaste` 后 `isComposingRef` 复位在 `act` 内确定性完成；
  - 全文移除已废弃的 `react-dom/test-utils` `Simulate`，改用原生 `Event('paste')` / `KeyboardEvent` / `CompositionEvent` / `InputEvent` 派发。
- **大文本粘贴分片/展开/孤儿占位符检测**：
  - `src/web-ui/src/flow_chat/utils/largePasteMetadata.ts:13-126`（`pickReferencedLargePastes` / `readLargePastesMetadata` / `expandLargePastes` / `findOrphanedLargePastePlaceholders` / `splitLargePasteText`）
  - 核对点：同长编号占位符（`[Pasted Content 1024 chars]` vs `[Pasted Content 1024 chars] #2`）按最长优先切分，不吞前缀、不二次重扫已展开正文；缺失编号占位符与中文占位符（`[已粘贴内容 2048 字符]`）准确标出孤儿项。
  - 真实 DOM 集成：`src/web-ui/src/flow_chat/components/RichTextInput.tsx:660-706,1586-1681`（粘贴超阈值文本生成 `data-large-paste-placeholder` 胶囊、展开回填完整正文、点击 `.rich-text-large-paste__remove` 同步清理 DOM 与映射表，且随后立即键入文本可正常更新受控 `value`）。
- **斜杠命令触发与键盘导航**：
  - `src/web-ui/src/flow_chat/components/RichTextInput.tsx:1214-1265`（行首 `/` 激活 `InlineTriggerState`）
  - `src/web-ui/src/flow_chat/components/composer/SlashCommandPicker.tsx:114-249`（`data-openbitfun-part="commandPicker"` / `commandItem` / `data-openbitfun-state="selected"`）
  - `src/web-ui/src/flow_chat/utils/slashCommand.ts:10-79` & `src/web-ui/src/flow_chat/utils/slashActionSelection.ts:13-63` & `src/web-ui/src/flow_chat/components/composer/slashPickerItems.ts:110-125`
  - 核对点：ArrowDown/Enter 驱动选中与执行、路径中段 `check src/app` 的 `/` 在真实 DOM 中不误触发命令面板、重新输入 `/` 后 `Escape` 干净收起不误触执行、`$` 触发技能面板、`btw` 会话内禁嵌套 `/btw`。
- **空输入边界、草稿恢复与 IME/快捷键防误触**：
  - `src/web-ui/src/flow_chat/components/composerSubmission.ts:8-18`（纯空白禁用，仅附图片时注入图片提示词）
  - `src/web-ui/src/flow_chat/components/chatInputDraftRecovery.ts:13-59`（同步清空四项状态、提交失败按 revision 判定 `current`/`stored`/`none`、重试成功后仅在草稿未改时清理）
  - `src/web-ui/src/flow_chat/store/promptSuggestionStore.ts:75-102`（非空/IME 组字/修饰键/被 target switcher 占用 Tab 时拦截）
  - `src/web-ui/src/flow_chat/components/RichTextInput.tsx:1809-1814`（IME `compositionstart` 期间及 `keyCode === 229` 时 `Enter`/`Escape` 阻断冒泡，不触发外部 `onKeyDown` 提交，`compositionend` 后正常放行）。

### 2. `CollabRoomStateMachine.test.ts`

- **时间戳规范化（零 1970 错位）**：
  - `src/web-ui/src/features/collab-room/collabRoomFormat.ts:58-131,178-194`（`normalizeEpochMs` / `dayKey` / `calendarDayDiff` / `formatMessageTime` / `formatDayDivider` / `formatRelativeActiveTime` / `shouldMergeWithPrevious`）
  - 核对点：Unix 秒（`< 1e12`）、Unix 毫秒、ISO 解析时间戳三者对齐同一本地日期与相对时间，跨秒/毫秒混合消息在 `MESSAGE_MERGE_WINDOW_MS`（5 分钟）边界内准确合批。
- **身份判定 `isSelf` 严格仅人类 & 防伪造 Agent 徽章**：
  - `src/web-ui/src/features/collab-room/collabRoomFormat.ts:47-53,144-169`（`findVerifiedAgent` / `resolveMessageIdentity`）
  - 核对点：`localDeviceId` 上挂载的 Dot Agent 与 `system` 消息 `isSelf` 均为 `false`；伪造未挂载的 `senderAgentId` 无法获得验证徽章。
- **双 Dot 提及路由、安全挂载参数与熔断恢复**：
  - `src/web-ui/src/features/collab-room/collabDotHelpers.ts:26-255`（`getMentionableAgents` 过滤静音 `observe` Dot、`buildDotMountParams` 零泄漏 `bearerToken`/`signingSecret`、`detectTrippedBreakerInTimeline` 在后续人类消息到来后自动复位、`dotThreadPartitionKey` 房间+线程分区）
  - `src/web-ui/src/features/collab-room/collabRoomFormat.ts:251-272`（`computeMentionTrigger` / `filterMentionTargets` 精准命中双 Dot 目标）
- **零字面 `\u00b7` 回归**：
  - 通过 `fileURLToPath(import.meta.url)` 相对定位 `src/features/collab-room`（脱离 `process.cwd()` 路径耦合），静态扫描 `CollabMessageList.tsx` / `CollabRoomWorkspace.tsx` / `collabRoomFormat.ts` / `collabDotHelpers.ts` 源码，并验证渲染行包含真实中点 ` · builder · dot`、绝不含字面 `\u00b7`。
- **断线重连、乱序过期快照丢弃与消息事件去重收敛**：
  - `src/web-ui/src/features/collab-room/CollabRoomWorkspace.tsx:219-344,391-402,940-943,1217-1227`
  - 核对点：`onConnection`/`onPresence` 断连与重连驱动 `collabRoom.connection.disconnected` -> `collabRoom.connection.connected`；`api.getRoom` 使用显式请求响应队列（未排队请求直接抛错，杜绝调用计数隐式耦合），严格断言首次拉取、双次重复 `onMessage` 乱序返回（滞后旧快照被 `detailReqGenByRoomRef` 代数守卫丢弃）及 `onDotProgress` 触发后的调用次数与精确 `data-event-id` 列表 `['evt_1', 'evt_2']`；`DotSubscriptionView` 与 `CollabDotProgressEvent` 测试夹具字段 100% 对齐 `src/web-ui/src/features/collab-room/types.ts:247-258,329-338`。

### 3. `SuperAgentApprovalFlow.test.tsx`

- **任务有效状态推导**：
  - `src/web-ui/src/app/scenes/super-agent/superAgentViewModel.ts:129-158`（`deriveMissionEffectiveStatus`）
  - 核对点：`pending`/`needs_review` 审批优先级高于运行中 delegation/worker；已被取代的失败 worker（`supersededBy`）不影响新 live worker 的 `ready_for_approval` / `merged` 收敛。
- **审批门控、同构批量审批与冲突细节展示**：
  - `src/web-ui/src/app/scenes/super-agent/SuperAgentApprovalsSection.tsx:12-18,44-49,65-76,115-151,180-205`
  - 核对点：`canApproveItem` 仅放行 `pending` 的 `merge_worktree`/`accept_readonly`；`canDiscardItem` 额外允许 `pending` `escalation`；混合类型不展示 `sa-approve-all-btn`，同构 `merge_worktree` 批量展示并一次回调全部审批项；`needs_review` 展示“需人工核对”并可展开 `gitResult` 冲突信息；`busyAction="resolveApprovals"` 期间按钮禁用防重入。
- **Approval Dock 优先级与 Store 批量审批状态收敛/错误态**：
  - `src/web-ui/src/app/scenes/super-agent/SuperAgentApprovalDock.tsx:22-88`（跳过非可执行 `escalation`，优先置顶首个可执行 `merge_worktree`）
  - `src/web-ui/src/core/super-agent/useSuperAgentStore.ts:192-219,472-477`（`resolveApprovals` 期间设置 `busyAction='resolveApprovals'`，成功后写入 `lastBatchResult` 并 await 刷新 `overview`；RPC 抛错时清理 `busyAction`、写入结构化 `error` 并继续上抛）
  - 测试夹具严格对齐 `VectorModelConfig`（`src/web-ui/src/core/super-agent/types.ts:387-395`，使用 `providerKind` / `endpoint` / `apiKeyMasked`）与 `AssistantViewItem`（`src/web-ui/src/app/scenes/super-agent/superAgentViewModel.ts:10-29`）。

### 4. `SettingsHotReload.test.tsx`

- **真实 `ConfigManager` 热重载传播与写盘失败回滚**：
  - `src/web-ui/src/infrastructure/config/services/ConfigManager.ts:657-672,881-915` & `src/web-ui/src/app/scenes/settings/pages/application/MessageSendingSettingsSection.tsx:15-59`
  - 仅 mock 底层传输边界 `configAPI`，让真实 `configManager` 缓存、变更队列、`watch` 广播与 `applyExternalReload()` 全链路执行。
  - 核对点：外部配置变化经 `configManager.applyExternalReload()` 批量重读并广播后，缓存与 UI 同步热更新为 `'queue'`；`configAPI.setConfig` 拒绝时，真实 `configManager.setConfig` 清理重叠缓存且不提交失败值，UI 保持旧值 `'queue'`、解除禁用并弹出 `notificationService.error('messageSending.saveFailed')`；后续合法写入正常落盘并刷新缓存与 UI。
- **真实 `SettingsScene` 未保存草稿拦截对话框、保存失败驻留、模态 Esc 与焦点恢复**：
  - `src/web-ui/src/app/scenes/settings/SettingsModalOverlay.tsx:21-35,65-130`
  - `src/web-ui/src/app/scenes/settings/SettingsScene.tsx:36-140`（不 mock `SettingsScene`，真实渲染 `ConfirmDialog` `data-testid="settings-unsaved-navigation-dialog"`；仅 stub `settingsRegistry` 的两页映射以避免拉起全量懒加载设置页，并 stub `SettingsNav` 避免 i18next 搜索索引初始化、点击仍直连真实 `useSettingsStore().openPage()`）
  - `src/web-ui/src/app/scenes/settings/settingsStore.ts:37-64` & `src/web-ui/src/infrastructure/config/settingsDraftRegistry.ts:154-285`
  - 核对点：存在脏草稿时切换页面弹出真实 `ConfirmDialog` 并列出草稿名称；点击 `changeGuard.saveAndLeave` 且保存返回 `false` 时驻留原页、置 `failed=true` 并切换错误提示 `changeGuard.saveFailed`；挂起态下 Esc 不关闭弹窗；点击 `changeGuard.keepEditing` 关闭确认框不切页；再次触发后点击 `changeGuard.discardAndLeave` 调用 `discard()` 并切到 `ai.models`；搜索框内 Esc 不冒泡关闭模态；未消费 Esc 退回上一场景（`git`），关闭后焦点准确还原至触发按钮 `opener`。

### 5. `rpc_error_concurrency_regression.rs`

- **未知方法与非法入参结构化错误（零 Panic）**：
  - `src/crates/flint/daemon-rpc/src/lib.rs:56-61,296-334`（`ERR_METHOD_NOT_FOUND = -32601`、`ERR_COMMAND_FAILED = -32000`）
  - `src/crates/flint/daemon-rpc/src/config.rs:668-715,1053-1165`（缺失 `path`/`value`、空路径、含空段 `app..broken`、非数组/非字符串 `paths`、空白 `reset_config.path`）
  - `src/crates/flint/daemon-rpc/src/flint_native.rs:6533-6545,6850-6960`（`flint_item_create` 缺必填字段、`flint_item_comment` 伪造 `author`、`flint_item_events` 混用正向/逆向分页、`memory_workbench_search` 错误字段类型）
- **损坏配置文件防静默覆盖与修复自愈**：
  - `src/crates/flint/daemon-rpc/src/config.rs:745-762,857-882,933-975`（`ConfigLoadState::Unreadable` 拒绝 `set_config` 盲写；磁盘修复后无需重启即可重新加载并合并写入）
- **高并发读写隔离不死锁、零丢写**：
  - 12 个并发 `set_config` 写不同叶子键 + 24 个并发 `get_config` 读 + 8 个并发 `flint_item_create`（SQLite WAL）+ 8 个并发 `flint_item_list`，在 15 秒超时预算内全部完成，落盘 `reload()` 验证 12 个键与 8 条 item 100% 持久存在。
- **NDJSON 线协议标准错误码与并发请求隔离**：
  - `src/crates/flint/daemon-rpc/src/lib.rs:849-1060`（`run_ndjson_server`）
  - 核对点：首帧必为 `flint://daemon-ready`；单次突发同时投递非法 JSON（`ERR_PARSE = -32700`）、错误版本 `1.0`（`ERR_INVALID_REQUEST = -32600`）、未知方法（`ERR_METHOD_NOT_FOUND = -32601`）、合法 `daemon_ping`、合法 `set_config` 与非法 `set_config`（`ERR_COMMAND_FAILED = -32000`），全部精确回包并在 EOF 时干净退出不挂起。

---

## 三、静态核对与 20B 销项记录

- 所有新增 TS/TSX 文件均标注 `// @vitest-environment jsdom` 与 `globalThis.IS_REACT_ACT_ENVIRONMENT = true`，所有 import 路径、导出符号与接口字段均逐一对照仓库真实源码静态核验。
- 车道 20B 闭环销项（对应 Poteto 20 评审）：
  - **P0-1**：`ChatInput.regression.test.tsx` 补齐 `beforeEach`/`afterEach` 同步 `requestAnimationFrame` / `cancelAnimationFrame` stub；
  - **P0-2**：`CollabRoomStateMachine.test.ts` 对齐 `DotSubscriptionView` 与 `CollabDotProgressEvent` 真实必填字段；
  - **P0-3**：`SuperAgentApprovalFlow.test.tsx` 对齐 `VectorModelConfig`（`providerKind`/`endpoint`）与 `AssistantViewItem` 全部必填字段；
  - **P1-1**：`CollabRoomStateMachine.test.ts` 以显式响应队列与严格调用次数/事件 ID 序列断言取代隐式 `getRoomCallCount` 耦合；
  - **P1-2**：`ChatInput.regression.test.tsx` 移除已废弃 `react-dom/test-utils` `Simulate`，改用标准 DOM 事件并补充 paste 后持续输入、路径中段 `/` 不触发及 `Escape` 关闭回归；
  - **P1-3**：`SettingsHotReload.test.tsx` 解除对 `ConfigManager` 与 `SettingsScene` 的 mock，真实覆盖 `configManager.applyExternalReload()` / `setConfig` 回滚缓存与 `SettingsScene` 真实 `ConfirmDialog` 草稿拦截状态机，并显式注释保留 `Select`/`SettingsNav`/`settingsRegistry` stub 的原因；
  - **P2-1**：`CollabRoomStateMachine.test.ts` 使用 `fileURLToPath(import.meta.url)` 定位源码目录，移除 `process.cwd()` 耦合；
  - **P2-2**：本审计文档同步刷新，与最终测试源码 100% 一致。
- Rust 集成测试仅使用 `src/crates/flint/daemon-rpc/Cargo.toml` 既有 `[dependencies]` / `[dev-dependencies]`（`flint_daemon_rpc`、`serde_json`、`tokio`、`tempfile`），所有公开函数与常量签名均对照 `src/lib.rs`、`src/config.rs`、`src/flint_native.rs` 静态核对。
- 未触碰任何生产代码，未在本机执行 `cargo`/`tsc`/`vite`/`vitest`/`eslint`。
