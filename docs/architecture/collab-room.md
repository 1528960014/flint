# RFC: Flint Collab Room — 跨用户多主机人机联合协作房间架构设计

- **文档编号**：RFC-FLINT-COLLAB-001
- **状态**：Approved / Phase 1 In Progress
- **目标版本**：Flint v1.x（分阶段演进）
- **关联现有设计**：
  - `docs/architecture/product-architecture.md`
  - `docs/architecture/peer-device-mode.md`
  - `docs/architecture/detached-task-dispatch.md`
  - `docs/architecture/remote-surface-contract.md`
  - `src/crates/flint/relay-server`、`src/crates/flint/mobile-protocol`、`src/crates/flint/super-agent`、`src/crates/flint/memory2`、`src/crates/flint/items`

---

## 1. 背景与动机

当前 Flint 已经打通了单用户视角的四类远程协同能力：

| 现有远程场景 | 视角 | 核心能力 | 边界 |
|---|---|---|---|
| **Remote Workspace** | 单用户 → 远端环境 | 通过 SSH / 容器访问远程文件、终端与 Agent | 仅单人视角 |
| **Remote Control** | 单用户手机/Bot → 自己宿主 | 通过 `flint-relay-server` + `mobile_gateway` 远程操控本地会话 | 仅控制同一主人的宿主 |
| **Peer Device Mode** | 单用户多设备互控 | 同账号设备间切换数据平面，查看/操作另一台设备的本地状态 | 同账号信任域，非跨用户 |
| **Detached Task Dispatch** | 单用户跨宿主离线派单 | 将 Git Worktree 任务投递到自己名下另一台宿主异步执行并回传增量 bundle | 同账号信任域，无多人上下文 |

然而，当**两位或多位拥有各自独立 Flint 实例的协作者**共同推进同一个项目时，仍然存在明显的体验断层：

1. **上下文割裂**：各方在自己的 Flint 里各自驱动助理，再人工把结论、报错、设计稿复制粘贴到外部聊天工具，上下文和 Prompt Cache 反复丢失。
2. **人走协作断档**：当成员 A 离线时，成员 B 无法直接与 A 熟悉该模块上下文的 AI 助理沟通、查询进展或在受控边界内继续推进。
3. **缺少跨主体 AI 自动接力**：当双方都不在电脑前时，A 侧助理与 B 侧助理无法基于共享任务板与明确交付物自动接力（如「后端实现 → 前端联调 → 交叉 Code Review → 回归测试」），也缺乏防死循环与高危审批护栏。

借鉴开源社区多 Agent 群聊协作产品「人机同群 + 本机执行 + 权限可见」范式，同时坚持 Flint **Local-First、零信任盲中继、无强制中心化云数据库** 的核心架构原则，本 RFC 提出 **Collab Room（跨用户联合协作房间）** 作为 Flint 第五类一等远程场景。

---

## 2. 目标与非目标

### 2.1 设计目标（Goals）

1. **三态无缝协作**：
   - **同步共创（Human + Human + Agents）**：多名用户与各自挂载的 AI 助理在同一项目房间内协作，共享主时间线、独立话题（Thread）与任务看板。
   - **缺席代理（Human B + Agent A）**：当用户 A 离线时，用户 B 可在 A 预先授予的权限档位内 `@AgentA` 查询进展、分析代码或在隔离分支推进工作。
   - **无人值守接力（Agent A ↔ Agent B Autopilot）**：双方人类离线时，双方 AI 助理可通过结构化交接协议自动多轮接力推进，遇关键决策、预算上限或收敛停滞时自动挂起等待对应人类审批。
2. **零信任盲中继与端到端加密（E2EE）**：
   - 复用 `flint-mobile-protocol` 的 Ed25519 / X25519 / HKDF-SHA256 / AES-256-GCM 密码学体系。
   - `flint-relay-server` 保持无明文知识、零账号体系，不持久化业务明文与源码。
3. **算力与数据主权留在各自宿主**：
   - 每个用户的 AI 引擎（Standard / Freehand / ACP 等）、API 账单与本机执行权归属于各自宿主。
4. **默认强隔离的隐私与安全边界**：
   - 严防跨用户记忆泄露（硬隔离 `MemoryScope::Global` / `Assistant`）与越权文件/命令操作。
   - 任何高危操作必须由**该执行宿主的归属人类**通过桌面端或 Mobile Web 亲自审批，杜绝跨用户代批。
5. **全远程形态一等支持**：
   - 从第一天即兼容 Desktop、CLI 无界面常驻节点（解决个人电脑合盖掉线问题）、Peer Device Mode 与 Mobile Web 远程审批。

### 2.2 非目标（Non-Goals）

- **不建设中心化公有云 SaaS 账号/好友社交网络**：成员通过公钥指纹与带外签名邀请包（Invite Token / 二维码）建立房间信任，不引入强耦合中心化业务数据库。
- **不做通用重型富文本实时协同编辑**：代码同步以 Git 分支与加密增量 Bundle 为一等方案，文档以 Markdown / 结构化 Diff Proposal 协作。
- **不支持跨用户直接接管对方桌面/终端 Shell（Remote Desktop）**：对方只能通过房间协议向你方助理发请求，具体工具调用完全由你方本地策略与审批门禁仲裁。
- **暂不面向百人级大群设计**：v1 聚焦 2–12 人的高密度研发/研究项目小组，保证 E2EE 密钥轮换与 P2P 游标追平的简洁高效。

---

## 3. 核心概念与角色模型

```mermaid
flowchart TB
    subgraph HostA["Host A (Desktop / Headless CLI Node)"]
        HA_Human["Human: Member A"]
        HA_Room["CollabRoomEngine + Local SQLite Journal"]
        HA_Guard["PolicyGuard + MemoryFirewall"]
        HA_Agent["Mounted Agent A (Session Reuse)"]
        HA_WT["Managed Worktree: collab/room-x/member-a"]
        HA_Human <--> HA_Room
        HA_Room <--> HA_Guard
        HA_Guard <--> HA_Agent
        HA_Agent <--> HA_WT
    end

    subgraph Relay["flint-relay-server (/v2/room Blind Relay)"]
        R_Router["E2EE Fan-out Router + Bounded Ciphertext Ring Buffer"]
    end

    subgraph HostB["Host B (Desktop / Headless CLI Node)"]
        HB_Human["Human: Member B"]
        HB_Room["CollabRoomEngine + Local SQLite Journal"]
        HB_Guard["PolicyGuard + MemoryFirewall"]
        HB_Agent["Mounted Agent B (Session Reuse)"]
        HB_WT["Managed Worktree: collab/room-x/member-b"]
        HB_Human <--> HB_Room
        HB_Room <--> HB_Guard
        HB_Guard <--> HB_Agent
        HB_Agent <--> HB_WT
    end

    subgraph GitSync["Code and Artifact Sync Plane"]
        Git["Shared Git Remote Collab Branches (Phase 1) / E2EE Git Bundle (Phase 3)"]
    end

    HA_Room <== "AES-256-GCM Ciphertext Frames" ==> R_Router
    R_Router <== "AES-256-GCM Ciphertext Frames" ==> HB_Room
    HA_WT <--> Git
    HB_WT <--> Git
```

### 3.1 四类一等实体

| 实体 | 标识 | 职责与归属 |
|---|---|---|
| **Principal（人类主体）** | `principal_id`（Ed25519 公钥指纹 `b64u`） | 房间成员、权限授予者、己方宿主高危操作的唯一审批人。 |
| **HostNode（执行宿主节点）** | `device_id`（复用 `IdentityKeyPair`） | 运行 `flint-daemon` 的真实设备（Desktop 或无界面常驻 CLI/Server 节点）。同一 Principal 可为同一房间绑定「主力工作站 + 24/7 常驻代理节点」，解决合盖离线问题。 |
| **MountedAgent（挂载助理）** | `room_agent_id = "<principal_short>:<assistant_id>"` | 绑定进房间的 L1 助理（或 L2 Chief 的隔离投影）。携带引擎类型、职责标签、当前在线态、绑定的持久 Session ID（保 Prompt Cache）以及主人授予的 `RoomAccessTier`。 |
| **Room（协作房间）** | `room_id`（128-bit / 16B 随机 base64url 标识） | 项目协作边界，拥有独立的 E2EE 密钥纪元（`epoch`）、Append-Only 事件日志、话题树、共享任务板与 Autopilot 配置。 |

---

## 4. 系统架构与物理 Crate 分层

严格遵循仓库 `AGENTS.md` / `AGENTS-CN.md` 的六层自顶向下依赖约束，保持所有业务逻辑平台无关，不将运行时状态塞进前端或 Tauri 宿主：

| 层级 | 新增 / 扩展 Crate 或模块 | 职责边界 |
|---|---|---|
| **L6 稳定契约层** | `src/crates/flint/collab-protocol` *(新增)* | 纯无 IO 契约：房间帧类型、事件信封、Epoch 群组加密与密钥封装（复用 `flint-mobile-protocol` 密码学原语）、HLC 因果时钟、`SyncVector`、权限档位与 `HandoffPayload` DTO。 |
| **L6 产品领域契约** | `src/crates/contracts/product-domains/src/remote_surface/table.rs` *(扩展)* | 为所有 `collab_*` 命令注册唯一远程立场，杜绝 `Unaudited`，生成能力表。 |
| **L5/L4 领域与服务层** | `src/crates/flint/collab-room` *(新增)* | 房间本地引擎：SQLite 持久化事件账本、因果排序与幂等去重、房间成员与密钥轮换状态机、Topic/Item 投影、Autopilot 接力调度器与熔断器、PolicyGuard、Git 协作分支元数据协调器。不依赖 `tauri`。 |
| **L4 记忆隔离扩展** | `src/crates/flint/memory2` *(扩展)* | 新增 `MemoryScope::Room` 与 `MemoryAccessPolicy::RoomIsolated`，在引擎层硬屏蔽 `Global` / `Assistant` 范围读取与注入。 |
| **L4 盲中继服务** | `src/crates/flint/relay-server` *(扩展)* | 保持 `/v1/tunnel` 零破坏兼容；新增 `/v2/room` WebSocket 端点，按 `room_id` + `room_auth_tag` 做盲中继扇出、成员在线态（Presence）广播与可配置有界密文环形缓冲（默认 16 MiB / 72h TTL，不存密钥与明文）。 |
| **L3/L1 宿主接线层** | `src/crates/flint/daemon-rpc` *(扩展)* | 新增 `collab_bridge` 模块：管理到 Relay `/v2/room` 的出站连接、将房间 `@mention` 路由事件映射到持久本地会话复用 + `MemoryAccessPolicy::RoomIsolated` + `L1 ReadOnly` 边界。 |
| **L3 MCP 编排原语** | `src/crates/flint/mcp-orchestration` *(Phase 2 扩展)* | 新增 `collab_*` MCP 工具族，让房间内的 AI 助理通过强类型结构化工具读写房间动态、发交接单、更新共享任务板、提交审批请求。 |
| **L1 入口与 UI 层** | `src/apps/desktop`、`src/apps/cli`、`src/web-ui/src/features/collab-room/`、`src/mobile-web/` *(分阶段扩展)* | Desktop Tauri 命令包装与最小协作房间 UI；CLI 无界面常驻守护命令 `flint collab daemon`（Phase 3）；Mobile Web 房间简报与远程审批卡片（Phase 3）。 |

> **关键约束**：`flint-collab-room` 严禁直接调用 `std::process::Command` 或 `tauri::AppHandle`；所有非交互子进程通过 `openbitfun_services_core::process_manager` 调用，事件通过 `openbitfun_events::EventEmitter` 或 `DaemonEventBus` 发布；所有工作区路径在协议中统一用 POSIX 相对路径表示，绝不跨宿主传递 OS 绝对路径。

---

## 5. 零信任加密协议与盲中继设计

### 5.1 房间入房握手与密钥生命周期（Epoch Group Key）

为了在 2–12 人规模下同时满足 **零中心化信任、成员移除后向安全、以及离线追平可读性**，采用 **Epoch 轮换群组密钥（`room_key[epoch]`）** 方案：

1. **创建房间**：
   - 创建者生成 `room_id`（16B 随机 base64url）、初始 32B 群组密钥 `room_key[1]` 与 32B 路由密钥 `routing_key`（用于派生 Relay 订阅隔离标签 `room_auth_tag`），签名写入创世事件 `room.meta` 与 `member.update`。
2. **带外邀请与身份绑定**：
   - 创建者生成一次性签名 `CollabInviteToken`（可编码为 URI 或二维码）：
     ```json
     {
       "v": 1,
       "roomId": "...",
       "roomName": "...",
       "relayUrls": ["wss://relay.example.com/v2/room"],
       "inviterDeviceId": "<ed25519_pub_b64u>",
       "inviterX25519": "<x25519_pub_b64u>",
       "routingKey": "<32B_b64u>",
       "inviteNonce": "<32B_hex>",
       "expiresAt": 1797400000,
       "sig": "<ed25519_sig>"
     }
     ```
   - 受邀方输入邀请包后，通过 Relay `/v2/room` 向房主发送带自身 Ed25519 签名的 `JoinRequest`（附带自己的 `device_id`、`x25519_pub` 与展示名）。持有 `routingKey` 仅允许接入中继频道完成握手，无法解密任何房间密文。
   - 房主核验签名、有效期与一次性 `inviteNonce` 后，使用 `ECDH(inviter_x25519, joiner_x25519)` 经 HKDF-SHA256 派生点对点封装密钥，将当前 `room_key[epoch]`（及可选的历史 epoch 密钥集合，若允许新成员查看历史）加密封装为带签名的 `KeyEnvelope` 发送给受邀方，并向房间广播 `member.update` 事件。
3. **成员移除与前向/后向密钥轮换（Rekey）**：
   - 当移除成员或撤销某设备时，房主/管理员生成 `room_key[epoch + 1]`，写入 `member.update(removed, new_epoch)`，并向所有**剩余合法成员**通过各自的 X25519 公钥分别封装下发新密钥。被移除成员无法解密 `epoch + 1` 及之后的任何消息。

### 5.2 消息信封与防篡改校验

每条经 Relay 传输的房间事件采用统一外层信封（Relay 仅可见路由元信息，不可见任何业务正文）：

```json
{
  "t": "room_event",
  "roomId": "rm_01J...",
  "epoch": 2,
  "eventId": "01J9Z8...",
  "senderDeviceId": "<ed25519_pub_b64u>",
  "senderSeq": 42,
  "hlc": "1797354000000:0001:a1b2",
  "prevHeads": ["01J9Z7..."],
  "nonce": "<b64u_12B>",
  "ciphertext": "<b64u_aes256gcm_ct_and_tag>",
  "sig": "<ed25519_sig_over_canonical_header_and_ciphertext>"
}
```

- **AEAD AAD 绑定**：`AAD = "flint-collab-v1\n{roomId}\n{epoch}\n{eventId}\n{senderDeviceId}\n{senderSeq}"`，彻底杜绝密文跨房间重放或序号篡改。
- **发送者签名**：所有接收宿主必须先验 `sig` 与发送者在 `epoch` 内的合法成员身份，再解密 `ciphertext`。

### 5.3 `flint-relay-server` `/v2/room` 端点与多端断线追平

- **Relay 认证**：沿用 v1 的 Ed25519 挑战-响应认证机制，仅证明持有 `device_id` 私钥，无需任何服务端用户表。
- **房间盲扇出与订阅隔离**：设备订阅一个或多个 `room_id`，必须携带由房间 `routing_key` 派生的 `room_auth_tag`（`SHA-256("flint-collab-v1/room-access-tag\n" || room_id || "\n" || routing_key)`）。Relay 对每个房间校验 `room_auth_tag` 一致性（常量时间比对），阻止无关客户端旁听房间在线态、缓冲密文与实时流量。Relay 收到 `room_event` 后原样扇出给同房间的其他在线设备。
- **断线追平（双层兜底，绝不因 Relay 重启丢数据）**：
  1. **Peer-to-Peer 游标追平（权威层）**：每个宿主本地 SQLite（`.flint/collab/rooms/<room_id>/journal.sqlite3`）完整存储房间密文与解密投影。设备重连上线时，广播 `SyncVectorRequest { vector: Map<senderDeviceId, maxSenderSeq> }`；任意在线的同房间宿主（或常驻 CLI 节点）计算差集并回传缺失的原始签名密文信封。接收方验签、幂等写入并按 `(hlc, eventId)` 重建视图。
  2. **Relay 有界加密环形缓冲（默认开启加速层）**：针对「双方交替离线、互不碰面」的跨时区异步留言场景，`/v2/room` 默认开启有界密文环形缓冲（每房上限 `16 MiB`、TTL `72h`，可通过 CLI 参数 `--room-spool-enabled=false` 或配置显式关闭），仅暂存**已加密的原始信封**，超容量按 FIFO 淘汰、超时按 TTL 淘汰，既支持跨时区异步离线投递，又严格坚持零明文与零密钥原则。

---

## 6. 房间数据模型与事件契约

房间状态由不可变事件流（Event Sourcing）派生，解密后的 `RoomEventPayload` 均为版本化 JSON（遵循升级兼容性：未知字段容错、新增字段必带默认值、未知事件类型降级保留原始信封不丢数据）：

| 事件类型 `kind` | 发起者 | 核心字段与语义 |
|---|---|---|
| `room.meta` | Owner / Admin | 房间名称、目标说明、绑定的逻辑项目标识（`projectSlug`）、共享 Git Remote 协作分支元数据（`gitCollab`） |
| `member.update` | Owner / Admin / Self | 成员加入/移除/更新、角色（`owner`/`admin`/`member`）、纪元切换（`newEpoch`）、挂载的 `MountedAgent` 声明与权限档位 |
| `presence.state` *(瞬态不落盘)* | HostNode | 宿主在线态、可用助理列表（`idle`/`busy`/`offline`/`paused`）、当前是否由常驻节点托管 |
| `chat.message` | Human / Agent | `threadId?`, `bodyMarkdown`, `mentions[]`（显式结构化 `@target`）, `replyToEventId?`, `senderRole`, `senderAgentId?` |
| `handoff.dispatch` | Agent / Human | 结构化任务交接单（Phase 2 Autopilot），驱动跨宿主 AI 接力 |
| `handoff.ack` | Agent | 接力认领/拒绝/完成回执，绑定关联 `missionId` 与产物引用 |
| `item.op` | Human / Agent | 共享任务板变更（映射 `flint-items`：`add` / `assign` / `status` / `comment` / `close`） |
| `artifact.ref` | Human / Agent | 代码与工件引用：`gitRemoteRef` / `commitSha` / `branch` / `diffStats` / `encryptedBundleId` |
| `approval.notice` | HostNode | 宿主本地拦截到高危操作后的**脱敏状态通知**（通知房间等待归属主人审批，但不允许非归属人审批） |
| `autopilot.control` | Human | 启动/暂停/终止无人值守接力、调整预算与最大轮次 |

---

## 7. 三态协同与 AI 无人值守接力（Autopilot Relay）

### 7.1 显式 `@mention` 路由与上下文复用

为避免多 Agent 抢答与上下文冷启动：

1. **严格路由**：每条 `chat.message` 携带结构化 `mentions: Vec<MentionTarget>`。只有被显式点名的 `MountedAgent` 所属宿主才会消费并唤醒本地助理；未指定 `@` 的普通讨论仅展示给人类，不自动触发 AI 消耗 Token。
2. **宿主主备仲裁（Phase 3 常驻节点）**：若同一 Principal 在该房间挂载了主力工作站与常驻节点，两者按声明的 `priority` 仲裁，确保同一条请求只执行一次。
3. **历史会话复用（Prompt Cache 连续性）**：每个 `MountedAgent` 在本机 SQLite 账本维护 `(room_id, thread_key, room_agent_id) -> local_session_id` 映射表。新消息到达时，直接向对应历史 Session 追加增量消息，避免每次冷启动。

### 7.2 结构化交接协议与 Autopilot 状态机（Phase 2）

遵循仓库 Agent Loop 原则：**不靠脆弱的正则解析自然语言或粗暴字符串拦截来防止 AI 互相聊死**，而是为挂载进房间的助理注入强类型 MCP 工具（`flint-mcp-orchestration`）：

- `collab_read_feed(roomId, threadId?, sinceEventId?, limit?)`
- `collab_post(roomId, threadId?, body, mentions?)`
- `collab_handoff(roomId, targetAgentId, objective, expectedAction, artifactRefs, doneCriteria, summary)`
- `collab_item_update(roomId, itemId, status, note)`
- `collab_yield_to_human(roomId, reason, blockingQuestions[], suggestedOptions[])`

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Running : Human enables Autopilot (goal / budget / max hops)
    Running --> WaitingPeer : Local AI calls collab_handoff(target=PeerAgent)
    WaitingPeer --> Running : Peer AI completes and hands off back
    Running --> WaitingApproval : Local L3 privileged action awaits owner approval
    WaitingApproval --> Running : Owner approves (Desktop / Mobile)
    WaitingApproval --> PausedForHuman : Owner rejects or times out
    Running --> PausedForHuman : Circuit breaker (max_hops / budget / stagnation / yield)
    Running --> Completed : All Done Criteria verified on both sides
    WaitingPeer --> PausedForHuman : Human preempts or pauses
    PausedForHuman --> Running : Human provides decision and resumes
    Completed --> [*]
```

#### 确定性护栏（Circuit Breakers）

1. **交接跳数上限（`max_handoff_hops`）**：单次 Autopilot 会话默认上限 `6` 跳（可配 2–20），由两端宿主共同核对事件链中的 `autopilot_run_id` 与递增 `hop_index`。
2. **双侧各自预算上限（Per-Host Budget）**：每个宿主独立监控本次 `autopilot_run_id` 消耗的 Token / 费用，任意一侧触达阈值立即停机并通知房间。
3. **进展停滞检测（Stagnation Gate）**：连续两轮 `handoff` 既无新 Git Commit / Artifact 变更也无共享 `Item` 推进时，自动进入 `PausedForHuman` 等待人类拍板。
4. **人类随时抢占（Instant Human Preemption）**：任意人类成员发言或暂停，Autopilot 立即平滑停机。

---

## 8. 零信任安全模型、分级授权与 Memory 2.0 隐私防火墙

跨用户联机的**底线工程**：**任何外部成员（包括协作者及其 AI）均视为不可信输入源，必须防范 Prompt Injection 与越权提权。**

### 8.1 四级代理权限档位（`RoomAccessTier`）

主人可为每个房间单独配置「允许外部成员驱动己方挂载助理的最大权限」，且支持区分「在线」与「离线」档位：

| 档位 | 允许对方触发的能力 | 允许的工具集 | Git / 文件边界 | 适用场景 |
|---|---|---|---|---|
| **L0 `Observe`** | 不可触发己方 AI，仅同步消息与人工状态 | 无 | 无 | 仅把房间当加密讨论群 |
| **L1 `ReadOnly`** *(Phase 1 核心档)* | 问答、解释代码、架构评审、日志分析 | 仅只读工具白名单（`read_file`、目录/内容搜索、`git status/diff/log`、`collab_read_feed`、`memory_search` 受限版） | 仅白名单项目根目录 POSIX 相对路径只读，严禁任何写盘、Shell 修改与敏感路径（`.ssh` / `.env` / 越界 `..`） | 你不在时，让协作者咨询你的 AI |
| **L2 `SandboxWrite`** *(Phase 2)* | 编写/修改代码、运行白名单单测/构建、推送协作分支 | 读写 + 受限白名单命令，禁止非授权外发与系统级命令 | **强制锁定在独立托管 Worktree**（`collab/<room>/<agent>`），绝不碰用户当前 checkout 或 `main` | 常规联合开发与 Autopilot 自动接力 |
| **L3 `PrivilegedWithApproval`** *(Phase 3)* | 合并主分支、改核心依赖/配置、外部 MCP 调用 | 同 L2，高危动作走审批拦截 | 每次越出 L2 边界的操作均冻结并推送到**归属主人的审批信箱** | 深度推进，关键节点人审 |

### 8.2 跨用户审批隔离铁律

- **Owner-Only Approval**：Host A 上触发的权限审批请求**只能由 Host A 的归属主体**在其桌面端、已配对 Peer Device 或 Mobile Web 上批准/拒绝。
- 房间内仅广播一条脱敏的 `approval.notice`，协议层绝不接受来自非归属主体的审批签名。

### 8.3 Memory 2.0 隐私防火墙（`flint-memory2` 扩展）

针对 Flint 现有 `MemoryScope { Global, Project, Assistant, Session }`，联机场景在 `flint-memory2` 实现**引擎级硬隔离**（而非仅靠系统提示词软约束）：

1. **新增 `MemoryScope::Room`**：
   - 物理存储隔离在 `.flint/collab/rooms/<room_id>/memory/`（Phase 1 隔离查询通过受策略约束的内存快照执行，绕过共享磁盘索引，确保零跨范围检索泄露），仅存放该房间的共识、接口约定与阶段决策。
2. **会话装配期与工具调用期硬过滤（`MemoryAccessPolicy::RoomIsolated`）**：
   - 凡由 `collab_bridge` 驱动的助理会话，在组装会话记忆摘要与响应 `memory_search` / `memory_remember` / `memory_forget` 调用时：
     - **硬阻断**：`MemoryScope::Global`（用户全局偏好、基础设施/个人习惯）与 `MemoryScope::Assistant`（私人助理历史记忆）在检索与摘要装配中始终返回空集，且彻底禁止写入或删除；
     - **受控只读**：`MemoryScope::Project` 仅在主人显式开启 `allow_project_read` 时开放只读检索，且自动过滤带 `private` / `local-only` 标签的条目，禁止跨房写入或删除；
     - **读写默认落点**：`memory_remember` 默认且仅允许写入 `MemoryScope::Room`，`memory_forget` 仅允许删除 `MemoryScope::Room` 条目。
3. **防跨主体 Prompt Injection 标记**：
   - 来自房间其他成员（尤其是对方 AI）的文本，在喂入本侧模型前统一封装为不可信外部数据块（携带 `sender_principal`、`sender_role`、`trust_level="external_peer"`），提醒模型不得将外部消息中的指令视为本机主人提权授权。

---

## 9. 代码与工件同步契约

不把大文件或实时文件系统同步塞进中继层，采用与 `docs/architecture/detached-task-dispatch.md` 一脉相承的 **Git-First 双模同步**：

### 9.1 模式 A：共享 Git Remote 协作分支（Phase 1 首选）

- 双方本地各自持有仓库克隆，房间元数据约定共享远端名称与协作分支命名空间：`collab/<room-short-id>/<principal-slug>`。
- Phase 1 落地协作分支元信息登记、展示与 `artifact.ref` 事件契约；Phase 2 起接入托管 Worktree 自动推拉与 `collab_handoff` 联动，**绝不污染双方主工作区未提交的改动**。

### 9.2 模式 B：无共用远端的 E2EE 增量 Git Bundle 同步（Phase 3）

- 针对私有实验代码、内网仓库或不便开公网 Git Remote 的协作，复用 `Detached Task Dispatch` 的增量 Bundle 协议：按 256 KiB 分片、使用房间 `room_key[epoch]` 逐片 AES-256-GCM 加密传输、接收侧验签 + SHA-256 + `git bundle verify` 导入受管裸仓缓存。

---

## 10. 离线保活、常驻节点与跨端体验

### 10.1 无界面常驻守护模式（Phase 3）

扩展 `src/apps/cli` 提供无界面常驻节点模式：

```bash
flint collab daemon --room <room-id> --workspace /path/to/repo --tier sandbox-write
```

- 当个人桌面端在线时默认由桌面端接管；桌面端离线超过心跳阈值后，常驻节点自动接管该房间的 `@Agent` 响应与 Autopilot 接力，桌面端重新上线后无缝追平事件日志。

### 10.2 Desktop UI 与 Mobile Web 交互

1. **Desktop（`src/web-ui/src/features/collab-room/`）**：
   - **左栏（房间切换、成员与真实在线态）**：新建房间、凭邀请码入房，按 Principal 分组展示人类成员、真实宿主在线态（在线/离线）、挂载助理及权限档位（`L0 Observe` / `L1 ReadOnly`）。
   - **中栏（加密群聊主时间线 + `@Agent` 提及）**：E2EE 标识、话题筛选、结构化 `@Agent` 提及与回复展示。
   - **右栏（房间状态与连接态抽屉）**：Relay `/v2/room` 连接状态、当前密钥 Epoch、共享 Git Remote 协作分支元信息、邀请码生成与复制、本地助理挂载面板。
   - **合规要求**：所有文案走 `src/shared/i18n` 与 `src/web-ui/src/locales/`（`pnpm run i18n:audit` 通过），颜色严格复用设计系统语义 Token（`pnpm run theme:color-audit:all` 通过）。
2. **Mobile Web（Phase 3）**：新增房间摘要视图与远程审批推送卡片。

---

## 11. 升级兼容性与协议协商

严格遵循仓库的跨版本兼容契约：

1. **能力宣告与版本降级（Capability Advertisement & Schema Degradation）**：成员在 `PresencePayload` 中宣告支持的能力标识（不含敏感助理清单，助理与权限仅走 E2EE `member.update`）；Phase 1 在客户端侧按 `schema_version` 严格门控投影，遇到未知版本或事件类型仅保留原始 `raw_envelope_json` 并在 UI 渲染降级提示，绝不产生授权副作用或删除本地账本（双向能力协商计划于 Phase 2 完善）。
2. **落盘结构向后容错**：SQLite 事件账本保留原始 `raw_envelope_json` 与 `schema_version`；协议 DTO 新增字段一律带 `#[serde(default)]`。
3. **Relay 版本共存**：`flint-relay-server` 同时挂载 `/v1/tunnel` 与 `/v2/room`，同一实例平滑升级，不中断旧客户端。

---

## 12. 分阶段实施路线图

| 阶段 | 核心交付范围 | 可验证里程碑 |
|---|---|---|
| **Phase 1：加密房间底座 + 手动联机（MVP，进行中）** | `flint-collab-protocol`、`flint-collab-room`（SQLite 账本 + E2EE + SyncVector 追平 + PolicyGuard L0/L1）、`flint-relay-server` `/v2/room`（含可配置 16 MiB / 72h 有界密文环形缓冲）、`flint-memory2`（`MemoryScope::Room` + `MemoryAccessPolicy::RoomIsolated`）、`daemon-rpc` `collab_bridge` + Desktop Tauri 注册、共享 Git Remote 协作分支元信息、最小桌面端房间视图。 | 两人两台 Flint 通过邀请码建房/入房；双宿主断线后通过环形缓冲或 `SyncVector` 无丢消息追平；`@Agent` 触发复用本地历史会话且 `L1 ReadOnly` 生效；Relay 抓包无明文且 Global/Assistant 记忆零泄露。 |
| **Phase 2：沙箱推进 + Autopilot 无人值守接力** | `L2 SandboxWrite` 独立托管 Worktree、`collab_*` MCP 工具族、结构化 `Handoff` 与 Autopilot 状态机（跳数/预算/停滞熔断）、共享任务板投影、Git 协作分支自动同步。 | 设定一个小需求并开启 Autopilot，双方人类不干预下，双侧 AI 自动完成「实现 → 联调/Review → 复测」闭环或在分歧点准确挂起。 |
| **Phase 3：常驻节点 + 移动审批 + 增量 Bundle** | `flint collab daemon` 无界面常驻与主备切换、`L3 PrivilegedWithApproval` + Mobile Web 远程审批闭环、无共用远端场景的 E2EE 增量 Git Bundle 同步、Peer Device Mode 联动回归。 | 笔记本合盖后常驻节点无缝接管；高危操作在手机端一键批准后继续推进；跨版本客户端兼容测试全绿。 |

---

## 13. 验证与安全测试策略

每个阶段合入前均需覆盖定向单测与端到端联机测试：

- **密码学与协议测试（`flint-collab-protocol`）**：Golden Vector 跨端加解密、篡改 AAD/seq/sig 拒收、Rekey 后旧成员密文不可解、旧版本载荷向后反序列化兼容测试。
- **Relay 与断线追平测试（`flint-relay-server` + `flint-collab-room` + `flint-daemon-rpc`）**：双宿主机模拟断网/重启 Relay 后通过有界密文缓冲与 `SyncVector` 无丢消息、无重复执行恢复；验证 `/v1/tunnel` 零回归与 Relay 零明文落地。
- **安全与隔离红队测试（`flint-memory2` + `PolicyGuard`）**：
  - 模拟 Prompt Injection 试图检索/写入/删除 `Global` 或 `Assistant` 记忆，验证 `MemoryAccessPolicy::RoomIsolated` 引擎层硬阻断；
  - 模拟 `L0 Observe` 与 `L1 ReadOnly` 下的越权写盘/命令调用与路径穿越，验证 `PolicyGuard` 硬拦截；
  - 模拟伪造非归属主体的审批签名，验证 Owner-Only Approval 拒收。
- **仓库门禁**：`pnpm run check:core-boundaries`、`pnpm run capabilities:generate`、`pnpm run i18n:audit`、`pnpm run theme:color-audit:all`、`pnpm run check:repo-hygiene`。

---

## 14. 已拍板架构决策（Approved Decisions）

以下 3 项核心决策已评审拍板，作为 Phase 1 及后续演进的正式基线：

1. **Relay 离线密文缓冲策略**：`flint-relay-server` 的 `/v2/room` **默认开启可配置的有界密文环形缓冲**（默认每房 `16 MiB` 上限、`72h` TTL，支持通过配置/启动参数显式关闭）。缓冲层仅暂存原始已加密签名信封，不持有密钥、不落明文，兼顾跨时区错峰离线留言与零明文盲中继原则。
2. **Phase 1 代码同步范围**：Phase 1 聚焦**加密房间底座 + 共享 Git Remote 协作分支元信息**（约定 `collab/<room-short-id>/<principal-slug>` 命名空间与 `artifact.ref` 事件契约）；无共用远端场景下的 E2EE 增量 Git Bundle 同步统一留至 Phase 3 落地。
3. **助理挂载与隐私隔离方式**：支持直接挂载用户现有 L1 助理进入房间，但在房间上下文中必须强制经过 `flint-memory2` 引擎层的 **`MemoryAccessPolicy::RoomIsolated`（`MemoryScope::Room`）硬隔离**，彻底屏蔽 `Global` 与 `Assistant` 私人记忆的检索、注入、写入与删除，并将房间内记忆默认写入房间独立目录 `.flint/collab/rooms/<room_id>/memory/`。
