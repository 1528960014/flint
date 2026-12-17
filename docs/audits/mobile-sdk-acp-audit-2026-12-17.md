# 移动端 App + Mobile SDK + ACP 协议包深度体检与加固审计报告

- **审计日期**：2026-12-17
- **审计范围**：
  1. `packages/flint-mobile-sdk`（跨端 Hermes/RN 兼容加密通信 SDK）
  2. `src/apps/mobile`（React Native / Expo 移动端应用）
  3. `packages/dsh-acp`（IDE 面向的 ACP JSON-RPC 协议桥接包）
- **文件围栏与兼容性声明**：
  - 全程严格隔离在允许路径内，未触碰 `src/web-ui/**`、`src/crates/**`、`src/apps/electron/**`、`scripts/**` 及 `docs/mobile/crypto-v1-vectors.json`。
  - 黄金向量 `packages/flint-mobile-sdk/tests/golden-vectors.test.ts` 与 `docs/mobile/crypto-v1-vectors.json` 保持 100% 字节级兼容（未修改任何签名规范、HKDF `info`、Base64URL 或 AES-256-GCM 封装逻辑）。
  - 本机未执行任何重型编译/测试命令（`tsc` / `vite` / `vitest` / `eslint` / `cargo` / `pnpm install`），所有更改均经逐行静态核对并交由远端构建节点实跑验证。

---

## 一、`packages/flint-mobile-sdk` 深度体检与修复清单

### 1. 发现与修复明细

| 编号 | 级别 | 位置 | 缺陷描述 | 修复方案 |
| --- | --- | --- | --- | --- |
| SDK-01 | **P0** | `packages/flint-mobile-sdk/src/transport.ts:106-118` | `decodeWsMessageData` 对二进制 WebSocket 帧（`Uint8Array` / `ArrayBuffer` / `ArrayBufferView`）调用严格 UTF-8 解码 `bytesToUtf8` 时未捕获 `RangeError`，非法 UTF-8 字节帧将直接触发 `ws.onmessage` 未捕获异常。 | 包裹 `try / catch`，非法 UTF-8 帧安全返回 `null` 并丢弃，保持会话健康。 |
| SDK-02 | **P0** | `packages/flint-mobile-sdk/src/transport.ts:298-336, 530-532, 633-677, 693-810` | 存在三类连接/重连状态竞争与资源泄漏：<br>1. `disconnect()` 在 LAN 并发探测或 Relay 握手中途调用时，不会立即终止正在运行的 `probeLanEndpoints` / `connectRelay` 定时器与挂起 socket，导致 `connect()` 悬挂至超时才返回；<br>2. 自动重连调用 `performConnectAttempt` 未写入 `this.connectingPromise`，若外部同时调用 `connect()` 会产生双活并行连接竞争；<br>3. `teardownActiveSocket` 将 `ws.onerror` 置为 `null` 而非 no-op，关闭 `CONNECTING` 态 socket 时在 Node `ws`/RN 上可能抛出未监听 `error` 事件。 | 引入 `activeProbeCleanup` 钩子并在 `disconnect()` 时立即 `abortActiveProbe()` 取消所有探测定时器与 socket；`scheduleReconnect()` 统一纳入 `this.connectingPromise` 并加引用比较；`teardownActiveSocket` 使用 no-op `ws.onerror = () => {}`。 |
| SDK-03 | **P1** | `packages/flint-mobile-sdk/src/transport.ts:23-24, 91-94, 364-436, 565, 579-582, 595` & `src/client.ts:104-105, 567-568` | 传输层缺少客户端主动心跳超时检测，在半开 TCP / NAT 静默断网场景下连接会长期假在线，且未提供可配置的心跳定时器与完整释放逻辑。 | 新增可选 `heartbeatIntervalMs` / `heartbeatTimeoutMs` 配置（默认关闭以 100% 兼容既有单测与无心跳 mock，启用后定时发送 `{ t: 'ping', ts }`，收到任意入站帧取消超时计时器，超时则安全关闭死连接、拒绝挂起 waiter 并按策略重连；断连/销毁时彻底清理双 timer）。 |
| SDK-04 | **P0** | `packages/flint-mobile-sdk/src/client.ts:145, 151, 263-351, 403-453, 585-631, 681-745, 764-796` | 1. 加密入站帧缺少同会话 AES-GCM nonce 重放保护；<br>2. 会话切换/断连时 `sessionKey` 及临时 X25519 私钥 `ephemeralSecretKey` 未主动清零（`.fill(0)`）；<br>3. `pair()` / `connect()` 并发或中途 `disconnect()` 时缺少操作序号栅栏，旧操作失败可能误拆新连接；<br>4. 切换不同 `hostId` 时未重置 `epoch/lastSeq` 游标，且 `catchUpEvents()` 失败时 `finally` 块会把缓冲的 live 事件误投递出去。 | 引入 `seenInboundNonces` 有界滑动集合（上限 8192，仅在 AEAD 验签通过后记录，防伪造帧内存 DoS）拦截重放帧并上报 `replay_detected`；新增 `clearSessionKey()` / `resetSyncState()` 清零敏感密钥与同步态；为 `pair`/`connect`/`disconnect` 增加 `activeOpSeq` 栅栏；仅在 `syncSucceeded === true` 时 flush 缓冲 live 事件。 |
| SDK-05 | **P1** | `packages/flint-mobile-sdk/src/pairing.ts:109-160, 186-188, 349-364, 465-480, 587-603, 708-724` | 1. `validateEndpoints` 未校验 URL 协议头，允许 `http://` / `javascript:` / 含控制字符或空主机名的非法端点通过配对校验；<br>2. `parsePairingUri` 未剥离尾随 `#fragment`，部分扫码器或剪贴板附带片段时会导致 base64url 解码失败；<br>3. 4 个握手校验函数（`verifyPairInitFrame` / `verifyPairOkFrame` / `verifyAuthHelloFrame` / `verifyAuthOkFrame`）在运行时缺少对畸形/缺失字段的防御性类型检查。 | 增加 `isValidWebSocketUrl()` 强制校验 `ws://` / `wss://`、禁止空白/控制字符及空 authority；在解析 query string 前剥离 `#fragment`；在 4 个校验入口补充对象及必需字符串字段校验并统一抛出 `MobileAuthError('invalid_signature', ...)`。 |
| SDK-06 | **P2** | `packages/flint-mobile-sdk/tests/transport-and-client.test.ts:382, 614` | 单测 mock 助理名含非中性个人风格名称。 | 统一中性化为 `Assistant Alpha`。 |

### 2. 黄金向量兼容性核对
- `docs/mobile/crypto-v1-vectors.json`：**零改动**。
- `packages/flint-mobile-sdk/tests/golden-vectors.test.ts`：所依赖的所有导出（`parsePairingUri`、`buildPairingUri`、`aesGcmSeal`、`aesGcmOpen`、5 组签名函数等）签名和语义均保持 100% 兼容。向量中的 `ws://192.0.2.10:18790/mobile/v1` 和 `wss://relay.example.com/v1/tunnel` 均满足 `isValidWebSocketUrl()`。

---

## 二、`src/apps/mobile` 深度体检与修复清单

### 1. 发现与修复明细

| 编号 | 级别 | 位置 | 缺陷描述 | 修复方案 |
| --- | --- | --- | --- | --- |
| MOB-01 | **P0** | `src/apps/mobile/src/storage/secureStore.ts:113-143, 187-212` | `loadOrCreateIdentity()` 与 `loadPairedHosts()` 直接 `JSON.parse()` 持久化载荷而未做异常捕获或结构校验；一旦 Keystore/SecureStore 数据损坏或截断，应用每次启动都会永久崩溃且无法自愈。 | 损坏的 identity 载荷自动清理并安全重新生成；`loadPairedHosts()` 捕获 JSON 解析异常并通过 `isValidPairedHostRecord()` 过滤脏记录，避免后续页面空引用崩溃。 |
| MOB-02 | **P0** | `src/apps/mobile/src/store/useConnectionStore.ts:72, 91-106, 161-281, 291-368` | 1. 快速切换主机、同时触发 `pairByQrUri` / `connectToHost` / `enterDemoMode` 或网络抖动自动重连时，缺少异步操作序号保护，旧连接 promise 晚返回时会覆盖新连接状态或泄漏孤儿 WebSocket；<br>2. `connectToHost` 失败分支未调用 `teardownCurrentClient()`，导致失败 client 及其监听/自动重连残留。 | 引入 `connectionOpSeq` 令牌及 `currentClient === client` 守卫：在每个 `await` 后检查是否已被新操作取代，取代则立即 `disconnect()` 退出；`connectToHost` 失败时主动 `teardownCurrentClient()` 彻底清理资源。 |
| MOB-03 | **P1** | `src/apps/mobile/src/store/useFlintMobileStore.ts:294, 308, 336-370, 377, 413, 497-511` | 1. `sendMessage()` 缺少 `sendingChat` 防重入锁，且发送失败时未回滚已插入的乐观用户消息，造成用户看到“幽灵已发送消息”；<br>2. `loadMoreHistory()` 捕获 `await` 之前的 `currentTurns` 快照并在返回后整体写回，会直接覆盖分页请求期间流式到达的新 delta；<br>3. `selectSession` / `loadMoreHistory` / `sendMessage` 返回时未检查 `activeClient === client`，切主机后旧响应可能污染新主机状态。 | 增加 `sendingChat` 防连点守卫；发送失败自动剔除对应 `optimisticUserTurnId`；`loadMoreHistory` 在 `set((state) => ...)` 内基于最新 `state.turnsBySession` 合并去重；关键异步回调校验 `activeClient === client`。 |
| MOB-04 | **P1** | `src/apps/mobile/src/demo/demoClient.ts:47-48, 84-90, 128-139, 188-204, 248-249, 516-520` & `tests/mobile-stores.test.ts:343` | 1. `DEMO_HOST_RECORD` 硬编码 RFC 1918 私网 IP 及非中性助理名/ID，`tests/mobile-stores.test.ts` 同样存在私网 IP 示例；<br>2. `DemoMobileClient.sendChat()` 在同一会话重复发送时直接覆盖 `activeStreamTimers` Map 条目而未 `clearInterval` 旧定时器，导致定时器泄漏与并发乱序推流。 | 私网地址全部替换为 RFC 5737 文档网段（`192.0.2.105`、`192.0.2.2`）与 `relay.example.com`，演示助理中性化为 `Researcher` (`asst_ops`)；新建流式 timer 前清理同会话旧 `interval`。 |
| MOB-05 | **P1** | `src/apps/mobile/app/pair.tsx:35-103, 124-135` | 1. 相机高频连续扫码回调在 React state 更新前即可重入 `submitPairingUri`，导致重复发起握手；<br>2. 手动粘贴链接缺少前置格式校验，`enterDemoMode` 按钮缺少防重复点击；<br>3. `deviceName` 初始值在异步 `bootstrap()` 完成后不会同步更新。 | 引入 `pairingInFlightRef` 同步锁与 2 秒同码去抖（`lastScannedRef`）；补充 `flint://pair/v1?` 前缀校验与 `enteringDemo` 禁用态；用 `useEffect` 同步 `savedDeviceName`。 |
| MOB-06 | **P1** | `src/apps/mobile/app/(tabs)/chat.tsx:30-48, 105-158` & `app/(tabs)/_layout.tsx:5, 11-31` & `app/devices.tsx:22-38, 105-125, 215-245` | 1. 聊天页从未展示 `lastError`，网络断连/RPC 报错时用户无感，且发送失败清空了草稿；`scrollToEnd` 的 `setTimeout` 在卸载时未清理；<br>2. 底部 Tab Bar 固定 `height: 60` 未适配手势导航条 / 底部安全区；<br>3. `devices.tsx` 保存名称无防连点与空值禁用，且设备名不随 store 同步，切换主机按钮在连接中可反复点击。 | 聊天页新增可关闭错误横幅（断连时提供一键重连）、发送失败自动恢复草稿、组件卸载清理 `scrollTimerRef`；Tab Bar 接入 `useSafeAreaInsets()` 动态计算底部安全区；`devices.tsx` 增加 `savingName` 状态、禁用校验与 `useEffect` 同步。 |

---

## 三、`packages/dsh-acp` 深度体检与修复清单

### 1. 发现与修复明细

| 编号 | 级别 | 位置 | 缺陷描述 | 修复方案 |
| --- | --- | --- | --- | --- |
| ACP-01 | **P0** | `packages/dsh-acp/src/bridge.ts:750-768` | `approval/request` 监听器调用 `conn.requestPermission(...)` 仅挂载了 `.then(onFulfilled)` 而未处理拒绝分支；若客户端在等待审批期间断开连接或返回 JSON-RPC 错误，promise rejection 将穿透审批瀑布流，导致 agent 工具调度挂起或触发未捕获异常。 | 补充 rejection handler：记录警告日志并收敛为 `'cancelled'` 返回，确保审批链安全收口。 |
| ACP-02 | **P0** | `packages/dsh-acp/src/bridge.ts:316, 873-948` | `loadSession()` 仅检查已加载完成的 `sessions` Map，未去重并发到达的同一冷会话 `session/load` 请求；在 `archive.inspect` / `agents.resume` 异步窗口期内并发加载会创建两个竞争同一 `SessionId` 的 agent 实例并覆盖前者，造成旧 agent 泄漏。 | 新增 `loadingSessions: Map<SessionId, Promise<SessionRecord>>` 并发去重表：第二个并发请求复用首个加载任务，完成后校验连接未关闭并回放历史；`finally` 精确清理去重项。 |
| ACP-03 | **P1** | `packages/dsh-acp/src/bridge.ts:1078-1093` | `prompt()` 监听 `record.agent.whenIdle()` 时缺少 rejection handler；若底层 agent 循环异常导致 `whenIdle()` reject，外部 `new Promise` 将永久悬挂，客户端请求永不 settle 且 `record.inflight` 永久锁死。 | 为 `whenIdle().then(...)` 补充 rejection 回调，清空 `record.inflight` 并以 `internalError(...)` 明确 reject 当前 prompt。 |
| ACP-04 | **P1** | `packages/dsh-acp/src/bridge.ts:1193-1203` | `validateSessionParams()` 直接访问 `params.mcpServers.length` 与 `isAbsolute(params.cwd)`，在面对缺省或畸形 JSON-RPC 参数（如 `mcpServers` 缺失或 `cwd` 非字符串）时会抛出原生 `TypeError` 而非标准 ACP `InvalidParams` 错误。 | 校验 `typeof params.cwd === 'string'` 与 `Array.isArray(params.mcpServers)`，统一抛出 `invalidParams(...)`。 |
| ACP-05 | **P1** | `packages/dsh-acp/src/app.ts:158-177` | `stdin` 退出监听仅绑定 `'end'` 未绑定 `'close'`，且未防重入也未处理 `ctx.root.fiber.dispose()` 失败分支；在子进程管道被强杀/仅触发 `close` 或销毁抛错时可能产生未处理拒绝或僵尸进程。 | 同时监听 `'end'` 与 `'close'` 并使用 `closing` 标志防重入；处理 `dispose()` rejection，记录 stderr 警告后以退出码 `1` 退出，卸载时完整解绑双监听。 |
| ACP-06 | **P1** | `packages/dsh-acp/src/tool-view.ts:97-108` | `toolLocations()` 未排除数组对象，且对 `offset`/`line` 仅校验 `typeof === 'number'`，会将 `NaN`、`Infinity`、小数或负数透传到 ACP `ToolCallLocation.line` 字段导致 IDE 跳转异常。 | 过滤 `Array.isArray(input)`，仅在 `Number.isInteger(line) && line >= 0` 时附带 `line` 字段。 |

---

## 四、新增与补强单测列表（待远端构建节点实跑验收）

1. **`packages/flint-mobile-sdk/tests/transport-and-client.test.ts`**：
   - `rejects replayed encrypted frames, ignores malformed binary UTF-8 frames, and keeps connection healthy`（覆盖非法二进制 UTF-8 帧不崩、重复 AES-GCM nonce 重放拦截、`replay_detected` 告警及后续正常 RPC 通信）
   - `aborts in-flight LAN probe immediately on disconnect and closes silent sockets on heartbeat timeout`（覆盖挂起 LAN 探测即时中断释放、客户端心跳超时断连与 `ping` 帧验证）
   - `rejects non-WebSocket endpoint schemes in QR URI and accepts trailing hash fragments`（覆盖非法 `http://` 端点拦截与尾随 `#fragment` 兼容）
2. **`src/apps/mobile/tests/mobile-stores.test.ts`**：
   - `recovers gracefully from corrupted identity and paired host payloads in secure storage`（覆盖损坏 identity 自愈重建、hosts JSON 损坏兜底与脏主机记录过滤）
   - `rolls back optimistic user turn when sendMessage fails and preserves live deltas during loadMoreHistory`（覆盖发送失败乐观消息回滚、分页加载期间并发流式 delta 不丢失）
   - `sorts Chief assistant first regardless of updatedAt order`（覆盖 Chief 置顶排序不变式）
3. **`packages/dsh-acp/tests/tool-view.spec.ts`**：
   - `filters invalid line numbers and array inputs in toolLocations`（覆盖数组输入、负数行号、`NaN`、小数行号过滤及 `parseToolArguments` 空串/截断 JSON 回退）
4. **`packages/dsh-acp/tests/session-load.spec.ts`**：
   - `deduplicates concurrent session/load calls for the same cold session`（覆盖冷会话并发 `session/load` 去重）
5. **`packages/dsh-acp/tests/approval-order.spec.ts`**：
   - `settles as cancelled instead of hanging when client permission request rejects`（覆盖客户端审批 RPC 拒绝时安全收敛为 `cancelled`）
6. **`packages/dsh-acp/tests/lifecycle.spec.ts`**：
   - `quiesces and disposes active sessions when client transport closes mid-turn`（覆盖回合中途传输关闭时会话静默终止与资源释放）

---

## 五、静态核对与合规自检

- **TS Import 与类型签名核对**：
  - `packages/flint-mobile-sdk`：遵循 `tsconfig.json`（`strict: true`、`noUncheckedIndexedAccess: true`、`moduleResolution: Bundler`、无 Node 专属内置类型），所有相对导入保留 `.js` 扩展名；新增 `DEFAULT_HEARTBEAT_INTERVAL_MS` / `DEFAULT_HEARTBEAT_TIMEOUT_MS` 已通过 `index.ts` 的 `export * from './transport.js'` 自动导出。
  - `src/apps/mobile`：遵循 `tsconfig.json`（`strict: true`、`jsx: react-jsx`），`useSafeAreaInsets` 来自已在 `package.json` 声明的 `react-native-safe-area-context`，无新增外部依赖。
  - `packages/dsh-acp`：遵循 `tsconfig.json`（`strict: true`、`exactOptionalPropertyTypes: true`、`noUncheckedIndexedAccess: true`、`verbatimModuleSyntax: true`、`erasableSyntaxOnly: true`、`moduleResolution: nodenext`），无违背 `exactOptionalPropertyTypes` 的属性赋值。
- **隐私与中性化扫描**：三子包源码、测试及本报告中零残留个人名称、零残留 RFC 1918 私网 IP 与本机绝对路径。
- **文件围栏核对**：所有新增/修改文件均严格位于允许路径内，`docs/mobile/crypto-v1-vectors.json` 未修改。
- **远端验收建议命令（供 Chief 在远端构建节点执行）**：
  - `pnpm --filter @flint/mobile-sdk type-check && pnpm --filter @flint/mobile-sdk test`
  - `pnpm --dir src/apps/mobile type-check && pnpm --dir src/apps/mobile test`
  - `pnpm --dir packages/dsh-acp build && pnpm --dir packages/dsh-acp test`
