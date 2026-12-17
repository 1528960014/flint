# Rust `flint-daemon-rpc` & `flint-spark-runtime` 性能、长会话内存与锁争用深度审计报告

- **审计日期**：2026-12-17
- **审计范围**：`src/crates/flint/daemon-rpc/**`、`src/crates/flint/spark-runtime/**`
- **兼容性约束**：100% 保持既有 JSON-RPC 方法名、请求参数与响应 JSON Schema、事件名称与载荷格式向后兼容
- **验证策略**：本机仅执行静态逐行类型/生命周期/借用审计与 `git diff --check`；完整 `cargo check / test / clippy` 统一交由远程多核构建机执行

---

## 1. 审计总览与核心结论

本次深度体检覆盖 `flint-daemon-rpc` 与 `flint-spark-runtime` 两个 crate 的高频 RPC 热路径、长会话状态驻留结构、文件系统/子进程同步阻塞点以及 stdio 事件推送管道。

整体架构已有较好的基础防线（例如 `sessions.rs` 的 `BoundedLruMap` 元数据/桶缓存、`chat_ai.rs` 的有界队列/流表、`kernel/manager.rs` 的 32 空闲会话 LRU 淘汰与 32 分片冷启动锁、`worker_pool.rs` 的 60s 空闲 worker 回收），但在以下三大维度仍存在可导致**长会话后内存缓慢上涨、网络盘/离线盘挂起时异步运行时卡顿、流式输出高峰与控制类 RPC 争用 stdout 锁**的真实隐患：

| 类别 | 发现数量 | 涉及模块 | 风险等级 | 状态 |
| --- | --- | --- | --- | --- |
| 异步 handler 内同步阻塞 I/O | 5 处热路径集群 | `workspace.rs`, `lib.rs`, `spark_runtime_bridge.rs`, `spark_bus_runtime.rs`, `host_dispatch.rs`, `worker_pool.rs` | P1 | 已加固 |
| 无界 Map / 连接池 / 句柄泄漏 | 6 处驻留表 | `filesystem.rs`, `skill_market_bridge.rs`, `acp_bridge.rs`, `mobile_gateway/events.rs`, `spark-runtime/rate_limit.rs`, `spark-runtime/spark_db.rs`, `spark-runtime/agent_bridge.rs` | P1 | 已加固 |
| 流式事件推送锁争用与背压 | 1 处核心管道 + 2 处子进程/HTTP 无界资源 | `lib.rs` (`forward_events`), `host_dispatch.rs` (`shell.exec`, `net.fetch`) | P1 | 已加固 |

---

## 2. 详细问题清单与加固方案

### 2.1 异步 Handler 内的同步阻塞 I/O 卸载

#### P1-IO-01：`WorkspaceStore` 高频目录读取与可用性探针阻塞 Tokio 工作线程
- **位置**：`src/crates/flint/daemon-rpc/src/workspace.rs`
- **根因**：
  1. `get_opened_workspaces` / `get_recent_workspaces` / `get_active_workspace` / `get_current_workspace` / `get_assistant_workspaces` 以及 `find_workspace_any` / `find_workspace_by_path` / `resolve_project_storage_info` / `find_assistant_workspace` 在异步任务中直接同步调用 `Path::is_dir()`（`refresh_availability`）。当工作区列表包含断开的网络映射盘、SMB 共享或休眠外置磁盘时，每次 `stat` 可阻塞数百毫秒至数秒，直接饿死 Tokio worker 线程。
  2. `catalog_snapshot` / `begin_catalog_update` / `CatalogUpdate::commit` 以及 `open_path` / `open_by_id` / `create_assistant_workspace` / `sync_identity_for_file_path` 在异步上下文直接同步执行 `load_catalog`、`save_catalog`、`canonicalize`、`create_dir_all`、`detect_workspace_type`。
- **修复**：
  - 将 `CatalogUpdate::commit` 改为 `async fn commit`，通过 `tokio::task::spawn_blocking` 卸载 `save_catalog`，并将 `load_catalog` 卸载到阻塞线程池。
  - 所有列表接口（`get_opened`、`get_recent`、`get_assistant_workspaces` 及对应 RPC handler）改用 `spawn_blocking` + `cached_directory_probe(Path::is_dir)`，不仅避免阻塞 Tokio 线程，还将同一批次内重复路径的 `stat` 合并为单次探测。
  - `open_path`、`open_by_id`、`set_active`、`create_assistant_workspace`、`sync_identity_from_disk_by_id`、`sync_identity_for_file_path`、`find_workspace_any`、`find_workspace_by_path`、`resolve_project_storage_info`、`find_assistant_workspace` 全部将磁盘路径探测与目录创建移出 Tokio worker 线程。
- **单测**：`workspace::tests::async_catalog_mutations_and_availability_reads_preserve_contract_under_concurrency`。

#### P1-IO-02：Bootstrap `check_path_exists` 直接阻塞异步线程
- **位置**：`src/crates/flint/daemon-rpc/src/lib.rs`
- **根因**：`check_path_exists` 在 `async move` 中直接调用 `std::path::Path::new(path).exists()`，遇到慢速路径或离线共享盘时直接阻塞 worker 线程。
- **修复**：改由 `tokio::task::spawn_blocking` 执行路径存在性检查，保持请求/响应契约完全一致。

#### P1-IO-03：`DaemonSparkRuntimeBridge::ensure_worker_pool` 首次启动阻塞异步运行时
- **位置**：`src/crates/flint/daemon-rpc/src/spark_runtime_bridge.rs`
- **根因**：`ensure_worker_pool` 在 `async fn` 内同步执行 `resolve_worker_host_path`（遍历多个候选路径并读取/写入 `worker_host.cjs`）和 `SparkWorkerPool::new`（同步调用 `detect_runtime()` 探测并执行 `bun --version` / `node --version` 子进程），显著拉长首次 Spark 调用时的全守护进程尾延迟。
- **修复**：新增 `resolve_worker_host_path_sync` 与 `materialize_embedded_worker_host_in`，在 `ensure_worker_pool` 内通过一次 `tokio::task::spawn_blocking` 完成脚本解析/落盘与 `detect_runtime()` 探测，再以 `SparkWorkerPool::from_runtime` 构造池实例。

#### P1-IO-04：`SparkBusRuntime` 定时调度与 RPC 在异步线程直接读写磁盘
- **位置**：`src/crates/flint/daemon-rpc/src/spark_bus_runtime.rs`
- **根因**：`start()` 启动期 `bootstrap_persisted_schedules`、`run_scheduler_loop` 周期性 `load_all_sparks()`、`run_job_inner` 执行前磁盘权限重检（`load_spark_disk_context`）与执行后 `record_run`、以及 `bus.schedule.*` / `cancel_all_for_spark` 均在 Tokio worker 线程上直接做同步 JSON 文件读写与目录遍历。
- **修复**：利用 `SparkScheduleStore: Clone` 特性，将上述全部同步文件读写与目录遍历卸载到 `tokio::task::spawn_blocking`。

#### P1-IO-05：`spark-runtime` 的 `dispatch_shell` 与 `JsWorkerPool::install_deps_in_dir` 同步探测阻塞
- **位置**：`src/crates/flint/spark-runtime/src/host_dispatch.rs`、`src/crates/flint/spark-runtime/src/worker_pool.rs`
- **根因**：
  - `dispatch_shell` / `dispatch_shell_in` 在异步路径中同步执行 `trusted_program_dirs()`、`which::which_in`、`canonicalize` 以及 `resolve_shell_cwd`。
  - `install_deps_in_dir` 在异步路径中同步执行 `package_json.exists()` 与 `which::which("pnpm")`。
- **修复**：将上述同步 PATH/文件系统探测统一移入 `tokio::task::spawn_blocking`。

---

### 2.2 无界缓存、驻留 Map 与资源句柄泄漏治理

#### P1-MEM-01：`LOCAL_FILE_WRITE_LOCKS` 全局文件路径锁表只增不减
- **位置**：`src/crates/flint/daemon-rpc/src/filesystem.rs`
- **根因**：`HashMap<PathBuf, Arc<Mutex<()>>>` 强引用所有曾写入过的文件路径与互斥锁，长会话编辑数千文件后永不释放。
- **修复**：改为 `LazyLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>>`。活跃并发写入者仍通过 `Weak::upgrade` 复用同一 `Arc<Mutex<()>>` 保证互斥正确性；当表项数达到 128 时自动清理 `strong_count() == 0` 的失效弱引用。
- **单测**：`filesystem::tests::local_write_guard_prunes_dead_weak_entries_and_reuses_live_lock`。

#### P1-MEM-02：`MARKET_DESCRIPTION_CACHE` 全局技能市场摘要缓存无容量上限
- **位置**：`src/crates/flint/daemon-rpc/src/skill_market_bridge.rs`
- **根因**：`HashMap<String, String>` 随技能市场浏览持续增长，无 LRU 或上限淘汰。
- **修复**：替换为 `LazyLock<RwLock<BoundedLruMap<String, String>>>`，上限 `MARKET_DESCRIPTION_CACHE_CAPACITY = 512`。
- **单测**：`skill_market_bridge::tests::market_description_cache_enforces_lru_capacity_cap`。

#### P1-MEM-03：`DaemonAcpBridge::session_permission_modes` 删除会话后未清理且无上限
- **位置**：`src/crates/flint/daemon-rpc/src/acp_bridge.rs`
- **根因**：`release_session` 未移除 `session_permission_modes` 中对应 `session_id` 的策略对象；且长会话期间从未回收已结束的空闲策略条目。
- **修复**：
  1. `release_session` 同步清理 `self.session_permission_modes.remove(sid)`。
  2. `session_policy` 新增 `MAX_IDLE_SESSION_POLICIES = 256` 阈值，超限时通过 `prune_idle_session_policies()` 仅回收无外部引用（`Arc::strong_count == 1`）且当前无活动 turn（`turn.is_none()`）的空闲条目，绝不影响活跃 lease。
- **单测**：`acp_bridge::turn_permissions_tests::release_session_and_idle_pruning_bound_acp_permission_policies`。

#### P1-MEM-04：`MobileEventHub::live_approvals` 未响应审批无限累积
- **位置**：`src/crates/flint/daemon-rpc/src/mobile_gateway/events.rs`
- **根因**：`resolved_approvals` 已有 64 条上限，但 `live_approvals` 在客户端未显式确认时可随事件流持续增长。
- **修复**：增加 `MAX_LIVE_APPROVALS = 256` 上限，满载写入新审批时按 `created_at` 淘汰最旧条目。
- **单测**：`mobile_gateway::events::tests::live_approvals_evicts_oldest_when_reaching_cap`。

#### P1-MEM-05：`MiniAppRateLimitState` 限流表无过期清理与上限保护
- **位置**：`src/crates/flint/spark-runtime/src/rate_limit.rs`
- **根因**：`entries: HashMap<String, (u32, u64)>` 对所有历史访问过的 Spark 永久保留记录。
- **修复**：增加 `MAX_TRACKED_RATE_LIMIT_APPS = 512` 阈值；新 `app_id` 触发阈值时先清理所有已超过 60s 窗口的过期项，若仍满载则淘汰 `window_start` 最旧条目。
- **单测**：`rate_limit::tests::rate_limit_evicts_stale_and_bounds_tracked_apps`。

#### P1-MEM-06：`SparkDbManager` SQLite 连接池无界占用文件句柄与 Page Cache
- **位置**：`src/crates/flint/spark-runtime/src/spark_db.rs`
- **根因**：每个打开过数据库的 Spark 都常驻一个打开的 `rusqlite::Connection`（含 SQLite WAL/SHM 文件描述符与 page cache），长期运行后文件描述符和常驻内存随访问过的 Spark 数量线性增长。
- **修复**：
  - 引入基于单调序号 `access_seq` 的空闲连接 LRU 淘汰机制，默认上限 `DEFAULT_MAX_OPEN_CONNECTIONS = 32`（并提供 `with_max_open_connections` 与 `open_connection_count` 供测试与调优）。
  - 仅通过 `try_lock` 淘汰无并发争用（`Arc::strong_count == 1`）的空闲连接槽，绝不阻塞活跃查询或破坏并发首开串行化语义。
  - `retire_empty_slot` 增加 `Arc::ptr_eq` 校验，确保只回收当前持有的空槽。
- **单测**：`spark_db::legacy_tests::lru_connection_pool_evicts_oldest_idle_spark_and_reopens_transparently`。

#### P2-MEM-07：`MiniAppAgentRunRegistry` 满载淘汰无序（可能误删最新活跃 Run）
- **位置**：`src/crates/flint/spark-runtime/src/agent_bridge.rs`
- **根因**：旧实现在 `records.len() >= self.max_records` 时调用 `records.keys().next()` 随机哈希顺序淘汰，可能导致刚注册的活跃 run 被立刻驱逐。
- **修复**：在单把锁内维护 `HashMap + VecDeque` 实现确定性 FIFO/LRU 顺序淘汰，重复注册同一 `turn_id` 时刷新其顺序而不产生重复项。
- **单测**：`agent_bridge::tests::agent_run_registry_evicts_oldest_in_fifo_order_and_never_exceeds_cap`。

---

### 2.3 流式事件推送合并、锁争用与子进程/网络资源上限

#### P1-LOCK-01：NDJSON `forward_events` 逐帧抢占 stdout 互斥锁并频繁 flush
- **位置**：`src/crates/flint/daemon-rpc/src/lib.rs`
- **根因**：流式 LLM 输出高峰期每秒产生大量 `agentic://text-chunk` 广播事件，`forward_events` 对每一条事件都单独加锁 `writer.lock().await` -> `write_all` -> `flush`，放大与并发 RPC 响应写回（切换会话、读取状态、取消任务等）的锁竞争和系统调用开销。
- **修复**：
  - 在 `forward_events` 收到首个事件后，使用非阻塞 `rx.try_recv()` 将已在通道中就绪的突发事件合并编码为连续 NDJSON 行（保持完全相同的每行一个 JSON-RPC 通知帧格式），单批上限 `EVENT_BATCH_MAX_FRAMES = 32` 或 `EVENT_BATCH_MAX_BYTES = 64 KiB`。
  - 整批通过一次 `write_encoded_chunk` 持锁写入并 flush，大幅减少 stdout 锁获取次数与 syscall；若某次大载荷导致 `batch` 容量膨胀超过 `2 * EVENT_BATCH_MAX_BYTES`，写完后收缩回 4 KiB 防止高水位驻留内存不释放。
- **单测**：`lib::tests::forward_events_coalesces_burst_notifications_without_losing_order_or_rpc_replies`。

#### P1-RES-01：`host_dispatch` 的 `shell.exec` 无输出字节上限、`net.fetch` 无请求超时
- **位置**：`src/crates/flint/spark-runtime/src/host_dispatch.rs`
- **根因**：
  - `dispatch_shell_in` 调用 `output_with_timeout(..., None)`，若子进程疯狂输出 stdout/stderr 会在超时前把 daemon 内存打满。
  - `dispatch_net` 构造的 `reqwest::Client` 未设置 `connect_timeout` 与 `timeout`，慢速或黑洞远端连接可无限挂起任务槽。
- **修复**：
  - 为 `dispatch_shell_in` 施加每管道 `MAX_SHELL_OUTPUT_BYTES = 4 MiB` 上限（复用 `process::collect_pipe` 的安全截断并继续排空管道逻辑，不影响子进程退出码）。
  - 为 `dispatch_net` 的 HTTP 客户端配置 `connect_timeout(15s)` 与 `timeout(60s)`。

---

## 3. 已验证安全的既有机制（复核记录）

本次审查同时逐项复核了其余核心模块，确认以下路径已具备合理的有界容量与锁粒度控制，未做破坏性改动：
1. `sessions.rs`：`SESSION_METADATA_CACHE`（2048 项 + 32 KiB 单项准入）、`SESSION_BUCKET_CACHE`（16 桶 + 2s TTL）、`NAVIGATION_COUNTS`（128 项）、`ViewCache`（16 视图）均已通过 `BoundedLruMap` 封顶，读写操作已卸载至 `spawn_blocking`。
2. `kernel/manager.rs`：`MAX_IDLE_CACHED_SESSIONS = 32` 与 `RECENT_REPLAY_JOURNALS = 16` 已在空闲会话淘汰时同步清理 `sessions`/`queues`/`bridges`/`collab_contexts`/`session_model_selections`/`session_mode_selections`/`session_last_used`。
3. `config.rs`：`set_path` 在持 `io_lock` 期间不持有 `state` 锁跨越磁盘写入，且写盘已卸载至 `spawn_blocking`。
4. `spark-runtime/worker_pool.rs`：60s 后台 reaper 通过 `Weak` 持有池引用（池销毁后自动退出），淘汰/停止子进程均在释放 `workers` 锁之后执行。

---

## 4. 文件变更清单

| 文件 | 变更摘要 |
| --- | --- |
| `src/crates/flint/daemon-rpc/src/lib.rs` | `check_path_exists` 卸载至 `spawn_blocking`；`forward_events` 突发事件批量合并写入与高水位缓冲收缩；补齐批量合并单测 |
| `src/crates/flint/daemon-rpc/src/workspace.rs` | 目录读写、`CatalogUpdate::commit`、`load_catalog` 与所有可用性探针卸载至 `spawn_blocking` 并按调用去重 `stat`；补齐并发单测 |
| `src/crates/flint/daemon-rpc/src/filesystem.rs` | `LOCAL_FILE_WRITE_LOCKS` 改为 `LazyLock` + `Weak` 弱引用表并自动回收失效条目；补齐回收单测 |
| `src/crates/flint/daemon-rpc/src/skill_market_bridge.rs` | `MARKET_DESCRIPTION_CACHE` 改为 512 上限 `BoundedLruMap`（`LazyLock`）；补齐淘汰单测 |
| `src/crates/flint/daemon-rpc/src/acp_bridge.rs` | `release_session` 清理策略槽；`session_permission_modes` 增加 256 空闲阈值安全回收；补齐单测 |
| `src/crates/flint/daemon-rpc/src/mobile_gateway/events.rs` | `live_approvals` 增加 256 上限最旧淘汰；补齐单测 |
| `src/crates/flint/daemon-rpc/src/spark_runtime_bridge.rs` | `ensure_worker_pool` 脚本落盘与运行时探测卸载至 `spawn_blocking` |
| `src/crates/flint/daemon-rpc/src/spark_bus_runtime.rs` | 启动 bootstrap、调度主循环、定时执行磁盘重检与 `bus.schedule.*` RPC 全部卸载至 `spawn_blocking` |
| `src/crates/flint/spark-runtime/src/rate_limit.rs` | `MiniAppRateLimitState` 增加过期窗口回收与 512 应用上限淘汰；补齐单测 |
| `src/crates/flint/spark-runtime/src/agent_bridge.rs` | `MiniAppAgentRunRegistry` 改为确定性 FIFO/LRU 队列淘汰；补齐单测 |
| `src/crates/flint/spark-runtime/src/spark_db.rs` | `SparkDbManager` 增加默认 32 连接 LRU 空闲连接池淘汰与安全槽位回收；补齐单测 |
| `src/crates/flint/spark-runtime/src/host_dispatch.rs` | `dispatch_shell` 路径/程序探测卸载至 `spawn_blocking` 并增加 4 MiB 管道上限；`dispatch_net` 增加连接/总超时 |
| `src/crates/flint/spark-runtime/src/worker_pool.rs` | `install_deps_in_dir` 的 `package.json` 与 `pnpm` 探测卸载至 `spawn_blocking` |
| `docs/audits/daemon-rpc-perf-audit-2026-12-17.md` | 本次深度性能、内存与锁争用审计与整改报告 |

---

## 5. 远程编译与回归验证清单（供 Chief 上构建机执行）

```bash
cargo check -p flint-spark-runtime -p flint-daemon-rpc --tests
cargo test -p flint-spark-runtime -- --nocapture
cargo test -p flint-daemon-rpc --lib -- --nocapture
cargo clippy -p flint-spark-runtime -p flint-daemon-rpc --tests -- -D warnings
```
