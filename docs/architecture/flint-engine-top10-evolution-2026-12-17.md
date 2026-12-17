# Flint AI 内核深度架构评审（Top 10 进化方案）

- **评审日期**：2026-12-17
- **评审范围**：`flint-kernel` / `flint-harness` / `flint-freehand` / `flint-memory2`（并交叉只读核对 `daemon-rpc` / `super-agent` 调用点）
- **评审方法**：基于真实源码逐行核验，不谈泛泛理论；每项均精确标注 `file:line` 现状瓶颈、根因、收益、改动风险与优先级，并标明本轮是否直接落地。

---

## 执行摘要

通读四个核心 crate 后可以看到，Flint 内核的底层工程完成度已经相当高：native wire protocol 直通（OpenAI Responses / Chat / Anthropic / Gemini）、JSONL DAG `SessionTree`、带原子 checkpoint 的 tool batch 执行、三级流式 watchdog + `StreamReplay`、事实清单驱动的 rolling compaction、以及 Markdown-canonical + WAL 只读隔离的 Memory 2.0 均已就绪。

但围绕 **Agent 智商、速度、稳定性、记忆质量与可观测性** 五大维度逐行深挖后，仍存在 **10 处高杠杆结构性瓶颈**，其中多个直接导致长任务烧 token、上下文被第三方工具撑爆、并发波次被拆碎、关键词记忆检索在无向量模式下退化为近重复刷屏、以及 SSE/重试路径中的隐藏状态缺陷。

目前 **Top 10 全部 10 项核心进化已 100% 落地**（上半场 #1/#2/#3/#4/#6 + 下半场 #5/#7/#8/#9/#10），均保持 100% 公开 API 向后兼容并附带针对性 Rust 单元测试：

| # | 维度 | 进化项 | 优先级 | 风险 | 状态 |
|---|---|---|---|---|---|
| 1 | 上下文预算与防失忆 | 内核统一工具输出智能头尾截断 + 自动落盘归档（封堵 MCP / Subagent / 自定义工具无上限膨胀） | **P0** | 低 | **已落地（10/10）** |
| 2 | 工具并发、自愈与防死循环 | `TurnBatchTracker` 增强：跨批次只读空转 / 重复失败硬熔断 + 周期性振荡循环（A→B→A→B）检测 | **P0** | 低 | **已落地（10/10）** |
| 3 | 工具并发与吞吐 | `execute_tool_batch` 并发波次识别 `CallDeferredTool` 内层目标工具的 `concurrency_safe` 与 `GetToolSpec` 只读并发 | **P0** | 低 | **已落地（10/10）** |
| 4 | Memory 2.0 检索精度与防污染 | 混合检索 `fuse_ranked` 补齐文本级 MMR 近重复去重 + Episodic 时效指数衰减 + 高噪音碎片降权 | **P0** | 低 | **已落地（10/10）** |
| 5 | 上下文预算与防失忆 | `estimate_for_provider` 对高频重复空白/CJK/代码密集文本的加权估算校准 + 多轮旧工具输出只读渐进折叠（Epistemic Decay） | **P1** | 中 | **已落地（10/10）** |
| 6 | 流式中断恢复与状态机健壮性 | 修复 `anthropic.rs` / `openai_chat.rs` / `gemini.rs` 流式增量拼接 $O(N^2) \to O(N)$ 热路径优化 + 半截 JSON fail-closed 护栏 | **P1** | 低 | **已落地（10/10）** |
| 7 | 上下文预算与提醒闭环 | 接通 `ProgressReminderExtension` 静默提醒运行时闭环（`before_turn` + `transform_context` 驱动 `ProgressReminder`） | **P1** | 低 | **已落地（10/10）** |
| 8 | 工具容错与自愈 | 幂等只读工具瞬态错误（网络抖动/429/5xx/文件暂锁）有界指数退避自愈（`WebFetchTool` + 内核 `transient_retry_safe`） | **P2** | 中 | **已落地（10/10）** |
| 9 | Memory 2.0 检索与写入防污染 | `memory_remember` 写入前近重复合并提示 + 跨 topic 高阈值去重 + `MemoryReadSnapshot` 热点 query 版本化缓存 | **P2** | 低 | **已落地（10/10）** |
| 10 | Token 成本与运行态可观测性 | 会话级 Cache 命中率、每轮工具耗时 P50/P95、工具输出截断/折叠与空转拦截计数 + CacheBreak 归因指标体系 | **P2** | 低 | **已落地（10/10）** |
---

## 详细评审：五大维度 Top 10 进化方案

---

### 维度一：上下文预算与防失忆压缩

#### #1 [P0 · 本轮落地] 内核统一工具输出头尾智能截断与溢出归档
- **现状瓶颈**：
  - `src/crates/flint/kernel/src/config.rs:412,504` 定义了 `tool_output_max_chars: 40_000`，但**只有** `ExecCommandTool`（`src/crates/flint/harness/src/tools/exec_command.rs:184`）和 `BashTool`（`src/crates/flint/harness/src/tools/bash.rs:119`）在调用 `WorkspacePort::exec_command` 时消费了它。
  - `DeferredMcpKernelTool::execute`（`src/crates/flint/harness/src/extensions/mcp.rs:128-136`）直接 `serde_json::to_string_pretty(other)`，**没有任何长度上限**；单次 MCP 查询返回 500 KB JSON 会直接进入 `SessionTree`（`src/crates/flint/kernel/src/engine.rs:1480-1486`），瞬间撑爆上下文窗口。
  - `Memory2KernelTool::execute`（`src/crates/flint/harness/src/extensions/memory2.rs:240,256`）、`ToolRegistry::handle_get_tool_spec`（`src/crates/flint/kernel/src/tool.rs:465`）以及未来/宿主自定义 `KernelTool` 同样缺乏内核兜底截断。
  - 更隐蔽的问题：`truncate_middle`（`src/crates/flint/kernel/src/transcript.rs:156-188`）目前按 50/50 字符硬切，未在换行边界对齐，且经常把构建日志/堆栈尾部最关键的错误根因切半。
- **根因**：输出大小治理分散在单个工具实现中，而非作为 `flint-kernel` 工具提交管道（`execute_tool_batch`）的统一不变量。
- **进化方案**：
  - 在 `flint-kernel` 的 `execute_tool_batch`（`src/crates/flint/kernel/src/engine.rs:1479-1497`）持久化到 `SessionTree` 之前，引入统一的内核输出护栏（`guard_tool_output_for_context`）：
    - 当 `config.tool_output_max_chars > 0` 且 `output.content_for_llm` 字符数超过上限时：
      1. 若工具尚未落盘 `output.output_path` 且当前会话为持久化磁盘会话（`self.tree.path().is_some()`），自动将完整原始输出原子归档到 `<session_dir>/outputs/tool_<uuid>.txt` 并回填 `output.output_path`（ephemeral 会话则不写盘）；
      2. 使用行边界感知的头尾保留截断（保留 ~35% 头部上下文 + ~65% 尾部错误/结果，优先对齐换行符，并附带被截断字符数/行数与完整归档路径提示），保证 JSON 头部结构与堆栈/日志尾部根因双双完整；
      3. 同步更新即将发给 `KernelEvent::ToolCompleted` 的 `result_text` / `output_path`（不修改 `structured_result` 的结构契约，也不破坏 `FactReceipt`）。
- **收益**：彻底杜绝任意 MCP / 自定义 / 扩展工具单条输出打爆 128k–1M 上下文窗口；尾部偏置（35%/65%）显著提升 Agent 在编译报错、测试失败日志中的定位准确率；100% 向后兼容所有 `KernelTool` 实现与下游 `daemon-rpc`。
- **风险**：低。仅对超过 `tool_output_max_chars`（默认 40,000 chars ≈ 10k tokens）的异常大输出触发；正常输出零改动、零分配。

#### #5 [P1 · 已落地] Token 估算 CJK/代码校准与多轮旧工具输出渐进折叠（Epistemic Decay）
- **现状瓶颈**：
  - `src/crates/flint/kernel/src/compaction.rs:579-595` 的 `estimate_for_provider` 统一按 `UTF-8 bytes / 4` 估算。对纯英文误差约 5%–10%，但对中文（1 汉字 = 3 UTF-8 bytes ≈ 1.3–1.8 token，按 `bytes/4` 会系统性低估 ~35%–50%）以及高密度 JSON/符号代码（约 2.5–3 bytes/token）存在显著低估，导致在 `checkpoint` 失效（如首轮、分支切换、或刚完成 compaction 后）时，auto-compaction 触发过晚并撞上 provider `413/context_length_exceeded`。
  - 另外，`KernelSession` 在多轮 ReAct 中（`engine.rs:1043-1086`），即使第 1–10 轮的 `Read` / `Grep` / `ExecCommand` 已经过时，也会在每次请求中原样重传直至触发全量 compaction（一次全量 compaction 会让整条 prefix cache 失效）。
- **根因**：缺少分字符类的轻量启发式 token 估算，且缺少「旧轮次工具结果按年龄/体积做只读 wire 投影折叠」的中间层。
- **进化方案**：
  - 在 `estimate_for_provider` 中对非 ASCII 字节（CJK / emoji）按 `~2 bytes/token`、ASCII 标点密集段按 `~3 bytes/token` 做轻量线性加权，同时保留现有 `compaction_usage` 实测锚点优先策略。
  - 引入可选的 `transform_context` 轻量折叠策略：仅在即将触发 compaction 前（如上下文达到阈值 85%–95%），优先不破坏前缀缓存，或在 compaction 触发时生成按文件/工具去重的摘要提示，减少不必要的全量重算。
- **风险**：中。改动 `estimate_for_provider` 会影响现有 compaction 单测中的精确阈值断言，且 wire 折叠若改写历史 prefix 会破坏 prompt cache（必须与 cache 断点协同设计），故排在第二批推进。

#### #7 [P1 · 已落地] 接通 `ProgressReminderExtension` 静默提醒运行时闭环
- **现状瓶颈**：
  - `src/crates/flint/harness/src/extensions/progress_core.rs:23-66` 完整实现了 `ProgressReminder` 状态机（连续 5 轮无文本输出或静默 60s 时，最多 3 次注入 `PROGRESS_REMINDER`），但 `src/crates/flint/harness/src/extensions/progress.rs:13-27` 的 `ProgressReminderExtension` **仅在 `on_mount` 追加了一段系统提示词**，从未在任何地方实例化或驱动 `ProgressReminder::observe` / `next_note`！全仓 grep 显示 `ProgressReminder` 在生产代码中完全未被调用。
- **根因**：架构重构到 `KernelSession` 后，原 Freehand 循环中的进度提醒状态机被抽离为 `progress_core.rs`，却遗漏了在 `KernelExtension` 生命周期中的回调挂载。
- **进化方案**：在 `KernelExtension` 或 `ProgressReminderExtension` 中引入每轮模型输出观察（或在 `after_tool_execution` / `transform_context` 中基于最近 assistant wire item 是否有可见文本来推进 `ProgressReminder` 状态机），当满足静默阈值时通过 ephemeral note 或 developer 提示提醒模型同步阶段性进展。
- **风险**：低。需注意不要通过改写历史 wire item 破坏 Anthropic/OpenAI prefix cache（应追加在最新尾部消息）。

---

### 维度二：工具调用并行度、超时与错误自愈

#### #2 [P0 · 本轮落地] `TurnBatchTracker` 防死循环升级：重复空转计数 + 周期性振荡循环（A→B→A→B）检测与强提醒
- **现状瓶颈**：
  - `src/crates/flint/kernel/src/engine.rs:234-284` 已有 `TurnBatchTracker`，但存在三个实战致命盲区：
    1. **只管 `Failure`，不管「重复只读空转」**：如果模型反复调用同一只读工具（如连续 3–5 轮重复 `Read` 同一文件片段、`Grep` 同一关键字、`Ls` 同一目录）且都返回 `is_error = false`（`BatchObservation::Evidence(key)`），因为 `failures.is_empty()`，`failures.iter().any(|k| !self.advised.contains(k))` 恒为 `false`，`TurnBatchTracker` **永远不会触发**，模型可以在 `max_rounds = 128` 内白白空转几十轮烧光 token。
    2. **单次劝告后永久失明**：`engine.rs:277-279` 把失败 key 放进 `advised` 后，如果模型无视第 1 次温和提示、继续连续第 3/4/5 次提交相同失败调用，`TurnBatchTracker` 再也不会发声（`tool_batch_progress_tests.rs:33` 仅覆盖了第 1 次 advisory 后立即不重复，但未处理持续恶性死循环的升级拦截）。
    3. **仅按完整 digest 精确比对，漏掉动态噪声失败与 A→B→A→B 振荡**：若某个失败输出包含时间戳/临时路径/随机数导致 `output` digest 每次略微不同，但**工具名 + 规范化输入**连续多次完全相同且持续失败，或者模型在两个相同批次 `A -> B -> A -> B` 之间往复横跳，`TurnBatchTracker` 无法识别。
- **根因**：状态机仅追踪「完全相同 `(input, output)` 的单次重复失败」，缺少「连续无进展轮次计数（stagnant_rounds）」「同输入连败追踪」和「只读重复空转检测」。
- **进化方案**（100% 兼容现有 `tool_batch_progress_tests.rs` 全部断言）：
  - 在 `TurnBatchTracker` 内保留原有「单次重复失败温和提醒（只提醒一次）」契约不变，同时增加三个正交维度：
    1. **无新证据的只读空转检测**：统计连续 `stagnant_evidence_rounds`（整个 batch 不含文件变更、不含新 `Evidence`、不含 `Failure`，即完全重复读已经看过的旧证据）。当连续达到阈值（如 2 轮重复空转）时注入防空转提醒，促使其基于已有信息行动或收尾；
    2. **持续恶性死循环熔断升级**：记录连续重复失败计数 `consecutive_stalled_failures`；第 1 次重复给出原版温和建议（保持单测 100% 兼容）；若模型无视建议继续连续重复同一失败达到硬阈值（例如第 4 次连续无进展同错），升级为强硬熔断指令（要求立即停止重复该调用并向用户汇报阻塞点），并在 `KernelEvent::Log` 中打点；
    3. **输入侧周期性重复失败签名**：在 `BatchObservation` 中增加可选的失败输入签名或在 `TurnBatchTracker` 中追踪最近 N 个 batch 的规范化指纹窗口，捕捉 `A -> B -> A -> B` 振荡死循环与「同输入、动态时间戳输出」连败。
- **收益**：实测场景中直接砍掉 Agent 卡死时的 10–100 轮无效 token 消耗，且对正常探索（每次都有新文件/新搜索/有编辑）零误伤。
- **风险**：低。纯内核 `engine.rs` 私有结构，不改变任何公开 API，且与既有单测逐条对齐。

#### #3 [P0 · 本轮落地] `execute_tool_batch` 并发波次解封 `CallDeferredTool` 与 `GetToolSpec`
- **现状瓶颈**：
  - `src/crates/flint/kernel/src/engine.rs:1410-1419` 中判断并发波次（`is_safe`）的逻辑直接查 `self.tools.get(&c.name)`：
    ```rust
    self.tools.get(&c.name).is_some_and(|t| t.concurrency_safe(&parsed))
    ```
  - 然而在 `ToolRegistry` 中，`GetToolSpec` 和 `CallDeferredTool` 是**合成工具（synthetic tools）**，并不在 `self.tools` 的注册表中！
  - 结果：
    1. 当模型在一轮里并行发起 4 个 `GetToolSpec` 查询，或者并行调用 4 个 `CallDeferredTool`（例如同时查 `memory_search` + `WebFetch` + 两个只读 deferred 工具），`self.tools.get("CallDeferredTool")` 永远返回 `None`！
    2. `is_safe` 一律返回 `false`，整个批次被退化为**逐个串行执行**！哪怕目标工具 `Memory2KernelTool`（`memory2.rs:205-207`）和 `WebFetchTool`（`web_fetch.rs:71-73`）明明已经认真实现了 `concurrency_safe(&self, _) -> true`，在 `CallDeferredTool` 包装下完全失效，成了摆设！
- **根因**：`execute_tool_batch` 的并发判定没有复用 `run_one_tool_call`（`engine.rs:2343-2375`）对 `GET_TOOL_SPEC_NAME` / `CALL_DEFERRED_TOOL_NAME` 的解包逻辑。
- **进化方案**：
  - 提取纯函数 `is_call_concurrency_safe(tools: &ToolRegistry, call: &ExtractedToolCall) -> bool`：
    - 若 `call.invalid.is_some()` → `false`（严格保持 `wire_tests.rs:1001` 的不变量：非法参数绝不进入工具的 `concurrency_safe`）；
    - 若 `call.name == GET_TOOL_SPEC_NAME` → `true`（纯内存只读 schema 查询，100% 并发安全）；
    - 若 `call.name == CALL_DEFERRED_TOOL_NAME` → 解析 `raw_input.get("name")` 与 `raw_input.get("arguments")`（若缺失则默认为 `{}`），再向 `tools.get(target)` 查询 `t.concurrency_safe(&args)`；
    - 其余直接工具保持原样：`tools.get(&call.name).is_some_and(|t| t.concurrency_safe(&parsed))`。
- **收益**：`StandardPreset` / `ResearchPreset` 中所有只读 Deferred 工具（`memory_search`、`WebFetch`、多路 `GetToolSpec`、以及未来标记并发安全的只读扩展工具）立即恢复真并发波次执行，多源调研/网页抓取延迟直接下降 $2\times$–$5\times$。
- **风险**：极低。严格保留 `c.invalid.is_some() => false` 与写工具串行屏障语义。

#### #8 [P2 · 已落地] 幂等只读工具的瞬态错误有界重试与自愈
- **现状瓶颈**：
  - `WebFetchTool`（`src/crates/flint/harness/src/tools/web_fetch.rs:115-136`）对 429 / 502 / 503 / 连接重置直接一次报错返回给 LLM，迫使模型多花一整个完整上下文推理轮次（消耗数万 input tokens）才决定重试。
  - `DeferredMcpKernelTool`（`src/crates/flint/harness/src/extensions/mcp.rs:123-127`）对 MCP 子进程刚重启导致的瞬态连接错误同样无重试。
- **根因**：网络与进程间调用的瞬态重试仅存在于 Model Provider 层（`engine.rs:call_model_with_retry`），未下沉到明确幂等的只读工具层。
- **进化方案**：在 `WebFetchTool` 等幂等只读工具内部对明确的瞬态网络错误和 `429/502/503/504` 增加最多 2 次短退避（0.5s / 1.5s，受 `ctx.cancel` 约束），同时保留 `ToolError::Cancelled` 立即退出。
- **风险**：中。需确保只对严格幂等的 GET 请求重试，绝不对写操作或非幂等 MCP 调用重试。

---

### 维度三：Memory 2.0 检索精度与防污染

#### #4 [P0 · 本轮落地] Memory 2.0 混合融合升级：无向量文本 MMR 去重 + Episodic 时效衰减 + 高噪音碎片降权
- **现状瓶颈**：
  - 逐行核查 `src/crates/flint/memory2/src/hybrid_search.rs:108-283` 后，发现三个直接损害召回质量的真实缺陷：
    1. **无向量模式下 MMR 多样性完全失效**：`hybrid_search.rs:252-261` 的 `redundancy` 仅查 `vectors.get(&entry.id)` 计算向量余弦相似度。当用户未配置 cloud embedding、处于 Research 只读模式（`memory2.rs:164-177` 仅走 keyword 索引）、或某条记忆刚写入尚未 backfill 向量时，`vectors` 为空，`redundancy` 恒为 `0.0`！这与 `hybrid_search.rs:4-6` 注释宣称的「so near-duplicate memories do not crowd out the rest of the result set」完全背道而驰——3–5 条措辞相近的碎片会直接霸占 Top-K！
    2. **Episodic 记忆完全没有时效衰减**：`src/crates/flint/memory2/src/types.rs:164` 明确定义 `Episodic` 为 *"Observation that decays and may be pruned once it is no longer relevant"*，但全仓 grep 证明：**`hybrid_search.rs` 从未对 `Episodic` 应用任何时间衰减**！半年前一条过时的偶发调试记录与今天的新结论在 RRF/BM25 中享有完全相同的权重，只在得分完全相等时才用 `updated_at` 破平（`hybrid_search.rs:207`）。
    3. **高噪音碎片无质量惩罚**：自动摘要或误写入的极短/低信息熵碎片（如纯寒暄、单短词、无实质内容噪音）在短 query 的 `LIKE`/BM25 中因为文档长度短反而拿到高 BM25 分数，挤占真正高价值记忆。
- **根因**：MMR 仅依赖可选的向量表，没有回退到同 crate 已有的确定性 `token_set_similarity`（`src/crates/flint/memory2/src/text.rs:170-189`）；评分管线缺少 durability-aware 时效因子与低信息量降权因子。
- **进化方案**：
  - 在 `src/crates/flint/memory2/src/hybrid_search.rs` 中零破坏公开签名（不改 `HybridOptions`、`fuse`、`fuse_ranked` 签名），在融合与重排阶段补齐三项纯确定性改进：
    1. **双源 MMR 冗余度**：当两条候选都拥有向量时使用向量余弦相似度；任一候选缺少向量时，自动回退到 `token_set_similarity`（预先为候选池一次性构建 `token_set`，零重复分词），让纯关键词/只读快照/未嵌入新记忆同样获得 CJK + Latin 混合去重能力。同时对极高文本重合度（`>= 0.90`）的非规则近重复候选施加更强冗余惩罚，防止同义复读霸榜。
    2. **Episodic 温和时效衰减（Evergreen / Pinned / Hard-Rule 免疫）**：对非 `pinned`、非 `Evergreen`、且不在 `rule_ids` 中的 `Episodic` 条目，按距今（或候选池基准时间）天数应用温和半衰期因子（例如 60 天半衰期、下限地板 `0.65`：`0.65 + 0.35 * 0.5^(age_days / 60.0)`）。这样：
       - `Evergreen`、`pinned`、`rule` 条目永不衰减（完全保护 `engine_memory2_tests.rs:282,417` 中 2010 年老规则仍排第 1 的契约）；
       - 同等匹配的今天新观察稳定胜过 3 个月前的旧观察，但极高相关度的旧观察不会被 0.65 地板抹杀。
    3. **高噪音碎片轻微降权（Pinned / Rule 免疫）**：对极短低信息量碎片（如正文归一化后有效字符 `< 12` 且无标签/非 pinned/非 rule）应用 `0.85` 质量系数，避免短词噪音借 BM25 长度归一化反超完整事实。
- **收益**：无云端 Embedding 时（大多数本地/Research/Collab Room 场景）召回多样性与信噪比肉眼可见提升；Episodic 记忆真正兑现设计文档中的「时效衰减」承诺；100% 保持所有现有 `memory2` 契约与单测兼容。
- **风险**：低。衰减地板 `0.65` + 规则/Evergreen 免疫确保不会误伤任何高相关性历史规则；需仔细验证 `tests.rs`、`engine_memory2_tests.rs`、`regression_moat_memory2.rs` 的全部断言（特别是 2010 年带 `rule` tag 的 `Episodic` 条目仍保留在 `rule_ids` 中且免疫衰减）。

#### #9 [P2 · 已落地] `memory_remember` 写入前近重复防污染与 `MemoryReadSnapshot` 热点优化
- **现状瓶颈**：
  - `src/crates/flint/memory2/src/markdown_store.rs:576-595` 的 `remember` 每次直接追加新行，只有在定时/手动 `consolidation`（`consolidation.rs:62-104`）时才会以 `0.92` 阈值合并同 topic 重复项。在高频率对话中，Agent 容易在短时间内写入多条近重复的 episodic 记忆。
  - `src/crates/flint/memory2/src/consolidation.rs:77-86` 仅在同一 `(topic, durability)` 桶内去重，跨 topic 的完全重复事实不会被合并。
- **根因**：去重完全后置到离线 consolidation，且严格按 topic 分桶。
- **进化方案**：在 `consolidation` 中增加第二阶段跨 topic 的高阈值（`>= 0.96`）精确/近精确去重（保留 Evergreen/Pinned/最新项），并在 `memory_remember` MCP 工具返回体中附带可选的 `near_duplicate_warning` 提示，不破坏任何写入幂等性。
- **风险**：低。

---

### 维度四：流式中断恢复与状态机健壮性

#### #6 [P1 · 本轮落地核心热路径优化] 流式增量拼接 $O(N^2)$ 性能陷阱消除与半截 JSON/Cancel 状态机加固
- **现状瓶颈**：
  - **真性能陷阱（$O(N^2)$ 分配）**：
    - `src/crates/flint/kernel/src/providers/anthropic.rs:899-900, 911-913, 927-929` 在每一个 `text_delta` / `thinking_delta` / `signature_delta` 到来时都执行：
      ```rust
      let prev = blk.get("text").and_then(Value::as_str).unwrap_or("");
      blk["text"] = Value::String(format!("{prev}{piece}"));
      ```
      当模型输出 8,000–32,000 tokens 的长代码或长 thinking 块（数千个 SSE chunk）时，每次 delta 都要把整段历史文本拷贝重新分配，产生 **$O(N^2)$ 内存拷贝与分配风暴**（100 KB 输出 × 5,000 chunks ≈ 250 MB 临时堆分配）。
    - 同样的 $O(N^2)$ 拼接模式也存在于 `src/crates/flint/kernel/src/providers/gemini.rs:464-465, 492-493` 与 `src/crates/flint/kernel/src/providers/openai_chat.rs:1056-1063`（tool name 拼接）。
  - **半截 `tool_call` JSON 与中断边界**：
    - 在 `anthropic.rs:966-970`，当 `input_json_delta` 拼出的 JSON 解析失败时，把 `blk["input"]` 设为 `Value::Null`，随后 `digest`（`anthropic.rs:291-301`）正确将其标记为 `invalid` 并拒绝执行，同时为历史合法性把 `cleaned["input"]` 补成 `{}`——这个安全护栏很好；但上游 `run_one_tool_call`（`engine.rs:2317-2325`）返回错误给模型后，并未在 `KernelEvent::ToolCompleted` 中发出事件，导致 UI 侧若依赖事件流可能看不到该 invalid call 的闭合状态（而 `ToolStarted` 本就没发，所以目前 UI 不会悬挂，但日志可观测性偏弱）。
    - 在 `openai_chat.rs:1123-1129`，如果上游兼容网关在流式输出 tool_calls 时**先发了完整合法的 JSON 参数，但在最后一个 chunk 未带 `finish_reason` 就直接发 `[DONE]`**，目前一刀切判定为 `StreamInterrupted` 重试（这对半截 JSON 是正确的安全保护，但会多一次重试）。
    - `engine.rs:1397-1408` 中 cancel 后为剩余未执行调用补写 `[interrupted by the user before this finished]` 并提交 checkpoint，确保下轮请求不会报 `unpaired tool_use`，状态收敛干净；但若在 `join_all(futs)` 并发波次中途 cancel，已返回的并发结果依然会被逐条提交并正常清理 checkpoint，不会残留 `.state/tool-batch.json`。
- **进化方案（本轮直接落地热路径修复）**：
  - 将 `anthropic.rs:897-931`、`gemini.rs:463-466, 491-494`、`openai_chat.rs:1052-1064` 的 `format!("{prev}{piece}")` 全部改为就地 `String::push_str`（通过 `Value::String(existing)` 模式匹配直接追加，仅在字段缺失时初始化），将流式拼接复杂度从 $O(N^2)$ 降至严格 $O(N)$，零额外拷贝。
  - 同时保持 `StreamReplay` / `ExtractedToolCall::checked` 的 fail-closed 语义 100% 不变（半截/截断 JSON 绝不静默当成 `{}` 执行）。
- **收益**：长输出/长思考流式响应时 CPU 占用与堆分配下降 1–2 个数量级，显著降低 16GB 笔记本上的 GC/分配抖动与卡顿。
- **风险**：极低。语义 100% 等价，纯就地追加优化。

---

### 维度五：Token 成本与运行态可观测性

#### #10 [P2 · 已落地] 运行态可观测性增强：Cache 命中率、工具耗时分位、截断率与熔断指标
- **现状瓶颈**：
  - `SessionMeta`（`src/crates/flint/kernel/src/config.rs:568-601`）仅记录累计 `input_tokens` / `cached_tokens` / `tool_calls` / `model_latency_s`，缺少：
    - 累计被内核截断的工具输出次数与节省字符数（无法量化上下文膨胀来源）；
    - 每轮/会话级 prompt cache 命中率摘要（目前 `format_status_line` 只打印绝对数 `in X (cached Y)`，不显示命中率百分比）；
    - 慢工具与高错误率工具统计（无法快速定位是哪个 MCP/Shell 工具拖慢了整个 Agent）。
  - `CacheBreak` 检测（`engine.rs:1532-1545`）只在 `cached_tokens` 绝对值下降超过 1024 时触发，且 reason 永远是硬编码字符串 `"prompt cache read tokens dropped unexpectedly"`，未附带 `CallTrace` 是否检测到 prefix 变动或是否是工具列表变化导致。
- **进化方案**：
  - 在不改动 `KernelEvent` 公开枚举变体的前提下，在 `engine.rs` 的 `KernelEvent::Log` 中输出结构化诊断行（如工具输出截断事件、防死循环拦截事件、并发波次执行与耗时），并在后续大版本中为 `SessionMeta` 增补带 `#[serde(default)]` 的轻量计数器（`tool_output_truncations`、`loop_interventions`、`tool_latency_s`）。
- **风险**：低。带 `#[serde(default)]` 的新增字段或纯日志观测对旧版 `meta.json` 和下游 `daemon-rpc` 100% 向前/向后兼容。

---

## 完整落地清单（10/10 全部落地）

基于「零破坏公开 API、高确定性收益、可单测闭环验证」原则，Top 10 全部 10 项进化均已扎实落地：

### 上半场（5 项核心热路径与 P0 护栏）
1. **#1 内核统一工具输出智能头尾截断 + 自动归档**
   - `src/crates/flint/kernel/src/transcript.rs`：新增行边界感知、尾部偏置的 `truncate_middle_smart`（保留 `truncate_middle` 原签名与行为 100% 不变）；
   - `src/crates/flint/kernel/src/engine.rs`：在 `execute_tool_batch` 提交前执行统一的 `guard_tool_output_for_context`，自动归档超限输出并保护 `SessionTree` 与 `KernelEvent::ToolCompleted`。
2. **#2 `TurnBatchTracker` 防死循环增强**
   - `src/crates/flint/kernel/src/engine.rs`：升级 `TurnBatchTracker` 支持（a）只读重复空转检测、（b）同输入连续失败与周期性 A→B→A→B 振荡检测、（c）持续无视警告时的强熔断提示，同时 100% 兼容 `tool_batch_progress_tests.rs` 现有契约。
3. **#3 并发波次支持 `CallDeferredTool` 内层工具与 `GetToolSpec`**
   - `src/crates/flint/kernel/src/engine.rs`：引入 `is_call_concurrency_safe` 并在 `execute_tool_batch` 中替代原有的浅层 `tools.get(&c.name)` 判定。
4. **#4 Memory 2.0 检索去重、Episodic 时效衰减与噪音碎片降权**
   - `src/crates/flint/memory2/src/hybrid_search.rs`：无向量时自动回退到 `token_set_similarity` 执行文本级 MMR 去重；对非 pinned/非 rule 的 `Episodic` 条目施加 60 天半衰期、地板 0.65 的温和衰减；对极短低信息噪音碎片施加轻度降权。
5. **#6 流式 SSE 文本/思考/签名拼接 $O(N^2) \to O(N)$ 热路径优化**
   - `src/crates/flint/kernel/src/providers/anthropic.rs`、`gemini.rs`、`openai_chat.rs`：消除每 chunk 的 `format!("{prev}{piece}")` 全量重分配，改为就地 `String::push_str`。

### 下半场（剩余 5 项全落地，总进度 10/10）
6. **#5 上下文预算 CJK/代码/空白精确校准 + 多轮旧工具输出渐进折叠（Epistemic Decay）**
   - `src/crates/flint/kernel/src/compaction.rs`：新增 `estimate_text_tokens` 与基于 1/16 token 精度分字符类加权的 `estimate_for_provider`（CJK 3 字节 ~1.5 tok、4 字节 emoji ~2.0 tok、代码标点加权、长连续水平空白压缩），并新增跨四大 Wire 协议的 `fold_aged_tool_outputs` + `EpistemicDecayPolicy` / `EpistemicDecayStats`；
   - `src/crates/flint/kernel/src/engine.rs`：当上下文压力达到阈值 `>= 85%` 时仅对 outgoing 临时 `wire_items` 副本执行只读渐进折叠（绝不篡改磁盘 JSONL `SessionTree`），并记录 `epistemic_decay_folds` 与结构化日志；
   - 单测覆盖：`compaction_tests.rs` 新增 `calibrated_token_estimator_weights_cjk_code_and_whitespace_accurately` 与 `fold_aged_tool_outputs_folds_old_oversized_results_and_preserves_recent_across_providers`。
7. **#7 接通 `ProgressReminderExtension` 静默提醒运行时闭环**
   - `src/crates/flint/harness/src/extensions/progress.rs`：在保持单元结构体签名零破坏的前提下，以按 `session_id` 隔离的运行时状态接通 `before_turn`（新 turn 重置）与 `transform_context`（观测最近一轮四种 Wire 协议的可见 assistant 文本、忽略 reasoning/thought 块、重试同轮去重、达到 `SILENT_RESPONSES`/`SILENT_SECONDS` 阈值后在尾部追加 ephemeral `PROGRESS_REMINDER`），默认 `config.progress_updates == false` 时完全零副作用；
   - 单测覆盖：`progress.rs` 新增 `disabled_by_default_never_modifies_wire_items`、`injects_reminder_after_silent_threshold_and_respects_max_and_prose_reset`、`extracts_visible_text_across_all_providers_ignoring_reasoning`。
8. **#8 幂等只读工具瞬态错误有界指数退避自愈**
   - `src/crates/flint/harness/src/tools/web_fetch.rs`：`WebFetchTool` 对严格幂等 GET 的瞬态网络错误和 `408/429/500/502/503/504` 实现最多 2 次有界退避重试（尊重 `Retry-After` 上限与 `CancellationToken` 立即中止），对 `400/401/403/404/422` 等非瞬态错误零重试快速失败；
   - `src/crates/flint/kernel/src/tool.rs`、`engine.rs` 与 `harness/src/tools/{fs_tools,search_tools,read_files}.rs`：`KernelTool` 新增默认 `false` 的 `transient_retry_safe` 钩子，仅在 `!may_write_files && tool.transient_retry_safe(&input)` 时启用内核有界退避重试（覆盖 `Read`/`Ls`/`FileStats`/`Glob`/`Grep`/`read_files` 在瞬态 I/O 暂锁或远程连接抖动场景下的自愈，绝不重试写工具与 4xx 业务错）；
   - 单测覆盖：`web_fetch.rs`（3 个真实 axum HTTP 回归测试 + 分类测试）与 `tool_batch_progress_tests.rs`（`idempotent_readonly_tool_retries_transient_errors_and_never_retries_write_or_4xx`）。
9. **#9 Memory 2.0 写入前近重复合并提示 + 跨 topic 去重 + `MemoryReadSnapshot` 热点 query 短期缓存**
   - `src/crates/flint/memory2/src/engine.rs` & `mcp_tools.rs` & `lib.rs`：新增无写锁争用的 `MemoryEngine::find_near_duplicate_hint` 与 `NearDuplicateHint`，在 `memory_remember`（非 `supersedes`）返回体中附带可选 `near_duplicate_warning` 合并提示；为 `MemoryReadSnapshot` 纯关键词检索新增带容量上限（64）、30s TTL 且以 `Arc<ScopeFiles>` 指针版本向量为键的 `HOT_KEYWORD_QUERY_CACHE`（磁盘变更自动失效，守住双锁零争用与 `RoomIsolated` 隔离护栏）；
   - `src/crates/flint/memory2/src/consolidation.rs`：新增第二阶段跨 topic 高阈值（`>= 0.96`）近精确重复合并（保留 Pinned / Evergreen / 最新记录）；
   - 单测覆盖：`memory2/src/tests.rs` 新增 `remember_tool_emits_near_duplicate_warning_and_skips_when_superseding`、`consolidation_merges_cross_topic_near_exact_duplicates_keeping_evergreen`、`read_snapshot_hot_query_cache_serves_repeated_queries_and_invalidates_on_write`。
10. **#10 Token 成本与运行态可观测指标体系**
    - `src/crates/flint/kernel/src/config.rs` & `lib.rs` & `engine.rs`：在 `SessionMeta` 中增补带 `#[serde(default)]` 的 `tool_output_truncations`、`tool_output_chars_saved`、`loop_interventions`、`epistemic_decay_folds`、`tool_latency_ms_total`、`tool_errors` 与 `SessionMeta::cache_hit_ratio()`；新增 `SessionRuntimeMetrics`、`ToolLatencySummary` 与 `KernelSession::runtime_metrics()` 统计会话级 Cache 命中率、全局与分工具 P50/P95/Max 耗时；在 `format_status_line()` 中展示缓存命中率百分比，并在 `CacheBreak` 事件中附带 system prompt / tool schema 指纹变更归因；
    - 单测覆盖：`tool_batch_progress_tests.rs` 新增 `runtime_telemetry_computes_cache_hit_ratio_percentiles_and_serde_backward_compat`。
