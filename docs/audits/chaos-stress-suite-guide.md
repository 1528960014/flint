# Flint 极限混沌压测与性能防退化套件指南（车道 13）

本指南对应车道 13 新建的四大混沌压测与防退化资产，所有用例均直击真实数据结构与持久化引擎（零 mock 核心逻辑、零修改生产代码），统一在 `gpu05` 远程构建机执行，禁止在 16GB 本机裸跑。

## 1. 资产清单

| 模块 | 文件路径 | 目标系统 |
| --- | --- | --- |
| 前端规模与性能护城河 | `src/web-ui/src/flow_chat/__tests__/chaosScalePerformance.test.ts` | `ModernFlowChatStore`、`ConversationDocumentProjection`、`ConversationViewProvider`、`useFlowChatVirtualizer`、`EventBatcher`、`inlineDiffModel` / `inlineDiffTruncation`、`largePasteMetadata` |
| Rust WAL 连续强杀恢复 | `src/crates/flint/super-agent/tests/chaos_wal_recovery.rs` | `flint-super-agent` (`SuperAgentStore`、`ChiefMemoryBridge`、`SuperAgentCoordinator`) |
| 协作房间断网重连与幂等 | `src/crates/flint/collab-room/tests/chaos_reconnect_idempotency.rs` | `flint-collab-room` (`CollabRoomManager`、`RoomJournal`、`DotBridgeStore`) |
| 一键执行入口（防本机误跑） | `scripts/run-chaos-suite.mjs` | Node 入口脚本，Windows/macOS 一律默认拒绝，Linux 须同时满足远端构建机标识与 `>= 24 GiB` RAM |

## 2. 压测场景与确定性阈值

### 2.1 前端长对话 / 300 轮回放 / 失活抑制 / 20MB Diff (`chaosScalePerformance.test.ts`)

1. **300 轮长对话 + 12,000+ 真 Markdown FlowItem 全量投影与 120 次高频流式追加**：
   - 构造 300 个已 settled 的 `DialogTurn`（每轮 2 个 `ModelRound` × 20 项 = 12,000 `FlowItem`）+ 1 个实时流式 `DialogTurn`；所有文本项均开启 `isMarkdown: true`，包含标题、列表、围栏代码块，并周期性生成 `> 3,000` 字符长篇 Markdown 报告，强制压入 `ConversationDocumentProjection` 的真实 `markdownSections` 分段与前缀缓存路径。
   - 断言：
     - 首次全量投影耗时 `< 1,500 ms`；
     - 首次 `ConversationDocumentProjection` 投影耗时 `< 2,500 ms`，硬断言命中 `markdownSection` 渲染块（`> 300` 个）且产生 `>= 20` 个 `start > 0` 的真实多段切分块；
     - 120 次连续流式 Markdown chunk 更新总耗时 `< 1,500 ms`，且 live turn 触发真实流式多段切分；
     - 300 轮历史已 settled 的 `VirtualItem` **100% 对象引用复用**（零重建、零内存放大）；
     - 叠加 `ConversationDocumentProjection` 重投影耗时 `< 350 ms`，所有 settled 文档行 **100% 对象引用复用**；
     - `store.getState().clear()` 彻底清空引用。
2. **RetainedViewMemory LRU 容量上限、会话切换快照命中与堆内存护栏**：
   - 连续写入 60 个视图，断言 `size <= MAX_RETAINED_SESSION_VIEWS`（3）且最早视图准确淘汰；
   - 两个 100 轮会话来回切换，断言 `createSessionVirtualItemProjector` 命中热缓存返回精确数组引用；
   - 连续在 `ModernFlowChatStore` 切换 60 个 25 轮新会话并执行 `clear()`，基于 `process.memoryUsage().heapUsed` 断言清理后堆增量严格受控（`< 256 MiB`），无失控线性滞留。
3. **切页失活（`isActive = false`）抑制与切回状态收敛**：
   - 挂载 `ConversationViewProvider`（40 轮初始会话）→ 切为 `isActive = false` → 触发 200 次高频流式更新并新增 5 轮对话。
   - 断言：失活期间组件 `renderCount` 增长为 `0`、`virtualItems` 保持原引用；切回 `isActive = true` 后立即收敛到全部 45 轮与最终文本 `burst-199`。
4. **虚拟列表亚像素抖动熔断 & 万行窗口边界**：
   - 对 `stabilizeMeasuredRowHeight` 连续注入 500 次 `< 0.5px` 亚像素 ping-pong 抖动（`>= 495` 次被熔断抑制），以及 40 次跨 `0.5px` 的 A/B 往返抖动（`>= 30` 次被 `MAX_NO_PROGRESS_REMEASURES` 熔断抑制），并验证真实增长 `+80px` 不被误杀。
   - 在 10,000 行虚拟列表上验证 `timelineOverscanRange` 严格限制单边最多 8 个 speculative 行、`visibleRowRange` 与 `virtualWindowPaddingPx` 几何精确。
5. **EventBatcher 万级高频 chunk 合并零丢字**：
   - 连续投递 10,000 个流式文本分片，验证合并为 `< 100` 次 flush、拼接后 100% 字符零丢失、总耗时 `< 500 ms`。
6. **20MB+ 超大 Diff 与大粘贴边界防护**：
   - 构造 `> 20MB`（200,000 行）双份代码与 `20MB` 单行压缩文本：
     - `shouldPreTruncateForDiff` 在 `< 50 ms` 内触发预截断；
     - `truncateForDiff` + `computeLineDiff` + `truncateDiffLines(..., 500)` 在 `< 1,000 ms` 内完成且输出行数 `<= 501`、单侧预览字符 `<= 30,000`；
     - 20,000 行单处中段修改走 `computeLineDiff` O(N) 前后缀快路径，耗时 `< 600 ms` 且精准检出 1 行新增 + 1 行删除；
     - `splitLargePasteText` / `findOrphanedLargePastePlaceholders` / `expandLargePastes` 处理 `> 4MB` 粘贴体耗时 `< 350 ms` 且不重扫已展开内容。

### 2.2 Rust SQLite WAL 连续强杀 10 次恢复 (`chaos_wal_recovery.rs`)

1. **`wal_survives_10_consecutive_kill_and_reopen_cycles_with_zero_loss_and_exact_profile_counts`**：
   - 在 `TempDir` 中循环 **10 轮**：
     - 另起独立连接持有 `DEFERRED` 读事务锁定 WAL 读标记，阻止自动 checkpoint 截断 `-wal`；
     - 每轮走完整 `dispatch_mission -> claim_runnable_workers -> begin_worker -> record_worker_handoff / settle_worker_exit -> resolve_approvals` 生命周期，轮换覆盖 `Approved` / `Rejected` / `Failed` 三种结局；
    - 同时起 **4 线程 × 独立 `SuperAgentStore`**（每线程使用独立 Markdown mirror 目录避免共享 `timeline.md`/`profile.md` 文件重命名竞态，聚焦 SQLite WAL 多连接写锁竞争）并发写入 `4 × 12 = 48` 条结构化 timeline 事件与 `4 × 3 = 12` 次画像计数增量；
    - 保持 pinned 读事务与未提交的 `BEGIN IMMEDIATE` 幽灵事务**处于活跃打开状态**（阻止 SQLite `close()` 自动 checkpoint 删除 `-wal`），硬断言 `.db-wal` 存在且大小 `> 32B`；
    - 将物理 `.db` + `.db-wal` 拷贝到独立崩溃恢复快照目录（刻意省略 `-shm` 迫使 SQLite 冷重建 WAL 索引），并向快照 `.db-wal` 尾部**每轮必注**撕裂坏帧（偶数轮注入残缺半写字节，奇数轮注入含未提交标记与错校验和的 4,120+17B 坏帧）；
    - 以全新 `SuperAgentStore` 冷打开崩溃快照目录与主库，直接用 `rusqlite::Connection` 全表扫描 `global_timeline`（绕开 `list_timeline` 的 200 条硬截断），双路校验：`PRAGMA journal_mode == "wal"`、`PRAGMA integrity_check == ["ok"]`、`PRAGMA foreign_key_check` 为空、全部 10 轮 missions 与 480 条 events 零丢失、幽灵行零残留、画像计数 `total_completed` / `total_failed` / `total_rejected` 100% 精确一致。
2. **`startup_reconciliation_recovers_in_flight_workers_after_simulated_daemon_kill`**：
   - 启动 6 个 `Running` worker 后将 `execution_epoch` 改写为已消亡旧进程 epoch，冷重启调用 `reconcile_on_startup()`，验证 6 个 worker 全部准确转入 `Interrupted` 且二次调用 100% 幂等。

### 2.3 协作房间断网 30s 重连 & 幂等防重放 (`chaos_reconnect_idempotency.rs`)

1. **`partition_30s_duplicate_storm_and_out_of_order_sync_vector_converge_with_zero_duplicates`**：
   - Alice / Bob / Carol 三节点建房并挂载本地 L1 ReadOnly 助手；
   - 模拟 30s 断网期间三端离线各发 15 条加密消息（共 45 条，含 3 条 `@mention`）；
   - 重连风暴 #1：先只投递 Alice 的奇数序号消息且每条复制 3 份 + 混入历史旧消息并确定性乱序洗牌，验证 Bob 恰好插入 7 条、去重其余全部，且 `SyncVector.received_above` 准确记录空洞；
   - 重连风暴 #2：模拟 Relay 重启切换 `relay_generation`（验证 `last_spool_seq` 归零），使用 4 KiB 最小页预算配合 ~1 KiB 密文信封通过 `collect_missing_envelopes_paginated` 多页拉取补齐 8 条缺口消息并重复投递两遍；
   - 3 端全网格 2x 乱序重复收敛后校验：三端 `SyncVector` 完全相等且 `received_above` 为空、SQLite `event_count()` 与去重后 timeline 长度严格相等、因果事件序列逐条一致、Bob `mention_jobs` 恰好只有 3 条不重复任务、三端 `PRAGMA integrity_check == "ok"`。
2. **`deferred_rekey_envelopes_and_conflicting_seq_replay_are_handled_atomically`**：
   - 断网期间 Alice 移除 Carol 并完成 Epoch 1 -> Epoch 2 + routing key 轮换，随后发送 5 条 Epoch-2 消息；
   - Bob 乱序收到 Epoch-2 密文早于 `KeyEnvelope` 到达 → 全部触发 `MissingEpochKey` 并幂等写入 `deferred_envelopes` → 提前 replay 保留不删 → 重复投递 `KeyEnvelope` 幂等生效 → `replay_deferred_envelopes` 原子提交全部 6 条事件并清空延迟表；
   - 构造复用已提交 `(sender_device_id, sender_seq)` 但篡改 `event_id` 与正文的重放冲突信封，验证被 `CollabRoomError::InvalidState` 严格拒绝。
3. **`dot_webhook_duplicate_event_ids_and_circuit_breaker_recovery_under_concurrency`**：
   - 验证传统 `X-Flint-Signature` 与 Standard Webhooks HMAC 签名校验及篡改拒绝；
   - 8 线程并发对相同 10 个 `(event_id, endpoint_slug)` 调用 `try_create_task_idempotent`，验证全库严格落库 10 条（零重复）；
   - 验证 `check_and_advance_hop` 对重复 `event_id` 不重复计数、超过 `max_hops = 4` 准确熔断为 `Tripped`，且人类发言 `reset_thread_hops` 后立即恢复通行。

## 3. `gpu05` 一键运行命令

先打印远程命令预览（安全只读，不在本机跑任何测试）：

```bash
node scripts/run-chaos-suite.mjs --print-remote --remote-dir ~/flint-desktop-preview-build
```

通过 SSH 直接在 `gpu05` 执行全套 3 个混沌模块：

```bash
node scripts/run-chaos-suite.mjs --ssh gpu05 --remote-dir ~/flint-desktop-preview-build
```

或在 `gpu05` 上按模块单独运行：

```bash
# 1. 前端混沌压测（走 test:run 以执行 pretest:run 构建依赖）
pnpm --dir src/web-ui run test:run -- src/flow_chat/__tests__/chaosScalePerformance.test.ts

# 2. Rust Super-Agent WAL 10x 强杀恢复
cargo test -p flint-super-agent --test chaos_wal_recovery -- --nocapture

# 3. Rust Collab-Room 断网重连与幂等防重放
cargo test -p flint-collab-room --test chaos_reconnect_idempotency -- --nocapture
```

> 安全保护：`scripts/run-chaos-suite.mjs` 对 Windows/macOS 本机一律默认拒绝（即使内存 `>= 32 GiB`）；在 Linux 上也必须同时满足远端构建机标识（主机名含 `gpu05`、`CI=true` 或 `FLINT_CHAOS_BUILD_HOST=1`）且总内存 `>= 24 GiB` 才会放行，否则立即拒绝执行（退出码 2）并打印经严格 shell 单引号转义的 `gpu05` 远程命令。

## 4. 读码审计记录（零修改生产代码，仅记录观察到的隐患线索）

1. **`src/crates/flint/super-agent/src/store.rs:424-430`**（中优先级观察）：
   - `PRAGMA journal_mode=WAL` 仅在 `schema == 0` 首次建库时设置；后续连接不再显式设置 `PRAGMA synchronous=NORMAL`（沿用 SQLite 默认 `FULL`，安全性更高但高并发写吞吐略低于 `collab-room` 的 `NORMAL`）。WAL 模式下虽由库头持久化保持 WAL，若外部工具曾切回 `DELETE` 模式，已有 `schema > 0` 的库不会自动切回 WAL。
2. **`src/web-ui/src/flow_chat/components/inlineDiffTruncation.ts:63-64`**（中优先级观察）：
   - `truncateForDiff` 在处理 20MB 多行文件时会先调用 `original.split('\n')` 和 `modified.split('\n')` 构造完整行数组后再切首尾各 125 行。20MB（约 20 万行）在 V8 下耗时可控（实测预算 < 2s），但若遇到 100MB+ 巨型日志文件会短暂产生数十万字符串对象峰值；后续如需支持百 MB 级 Diff，可改为仅扫描前后 `halfLines` 个 `\n` 偏移量做零全量 `split` 切片。
3. **`src/crates/flint/collab-room/src/journal.rs:705-714`**（低优先级观察）：
   - `events_missing_for_paginated` 在拉取缺失事件时会按 `(hlc, event_id)` 扫描当前游标之后的行，在应用层通过 `peer_vector.is_missing(&sender, seq)` 过滤；当房间积累数万条历史事件且对端仅缺末尾几条时，首次无游标同步需扫描全表行索引。当前测试规模与日常房间完全充裕，若未来单房突破 10 万事件可考虑按 `sender_device_id` 水位索引剪枝。
