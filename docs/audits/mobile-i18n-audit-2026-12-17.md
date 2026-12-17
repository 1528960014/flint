# 移动端协议对齐 + 全仓 i18n 双语一致性审计报告（2026-12-17）

> 车道 14 · 静态直读 + 纯文本 AST/JSON 校验（严格遵守本机禁跑 `cargo` / `tsc` / `vite` / `vitest` / `eslint` 红线及路径围栏）。

---

## 一、前后量化对比总表

| 审计维度 | 修复前 | 修复后 | 收敛变化 |
| :--- | :---: | :---: | :--- |
| `mobile-protocol` 桌面控制契约 DTO & 常量覆盖（`docs/mobile/desktop-control-rpc-v1.md`） | 0 / 6 RPCs & 0 / 1 Event | **6 / 6 RPCs + 1 / 1 Event + 3 核心 DTO** | 新增 `desktop_control.rs` + 5 项契约序列化单测 |
| `en-US` / `zh-CN` / `zh-TW` 三语总 key 数（42 命名空间 + shared） | `15006 / 15006 / 14841` | **`15103 / 15103 / 15103`** | 三语 100% 等量齐平 |
| Web UI 静态 `t(...)` 引用缺失 key 数（`i18n-audit.mjs` 口径） | **101 处（97 个唯一 key）** | **0 处（0 个唯一 key）** | **-100%**（全部补齐 en-US / zh-CN / zh-TW） |
| `zh-TW` 跨语言缺失 key 数（相对 `en-US` / `zh-CN`） | **172 个**（分布于 13 个 JSON） | **0 个** | **-100%** |
| `zh-TW` 过期多余 key 数（`components.json`） | **7 个** | **0 个** | **-100%** |
| 中英文插值占位符（`{{var}}` / `{var}`）错配数 | 0 | **0** | 保持 0 违规 |
| `zh-CN` / `zh-TW` 漏译英文错误文案（`errors.json` & `panels/git.json`） | **50 条 × 2 语言 = 100 处** | **0 处** | **-100%** |
| 乱码（`U+FFFD`） / `en-US` 混入中文字符 | 0 / 0 | **0 / 0** | 保持 0 违规 |
| `git diff --check` | — | **退出码 0** | 0 空白/冲突标记错误 |

---

## 二、移动端协议三方对账表

### 2.1 桌面控制协议（`docs/mobile/desktop-control-rpc-v1.md`）

对账范围：
- 契约文档：`docs/mobile/desktop-control-rpc-v1.md`
- 协议 crate：`src/crates/flint/mobile-protocol/src/desktop_control.rs`（本车道新增并重导出）
- 后端实现（只读核查）：`src/crates/flint/daemon-rpc/src/mobile_gateway/mod.rs`
- 桌面端客户端（只读核查）：`src/web-ui/src/infrastructure/api/service-api/MobileGatewayAPI.ts`

| 项目 | 文档规范 | `daemon-rpc` 实现（行号） | `MobileGatewayAPI.ts`（行号） | `mobile-protocol` 契约 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :---: |
| `mobile_gateway_status` | `{}` → `MobileGatewayStatus` | `mod.rs:691-697` | `MobileGatewayAPI.ts:237-256` | `desktop_control.rs:16,52-75` | ✅ 100% 一致 |
| `mobile_gateway_configure` | `{ enabled?, lanPort?, relayUrl?: string\|null, hostName? }` → `MobileGatewayStatus` | `mod.rs:703-736`（`unwrap_request` + `deserialize_double_option`） | `MobileGatewayAPI.ts:258-282`（发 `{ request }`） | `desktop_control.rs:17,96-119` | ✅ 100% 一致 |
| `mobile_gateway_create_pairing_qr` | `{ ttlSecs?, includeRelay? }` → `MobilePairingQrResult` | `mod.rs:743-762` | `MobileGatewayAPI.ts:284-302` | `desktop_control.rs:18,80-90,122-133` | ✅ 100% 一致 |
| `mobile_gateway_list_devices` | `{}` → `{ devices: TrustedMobileDevice[] }` | `mod.rs:768-774` | `MobileGatewayAPI.ts:304-319` | `desktop_control.rs:19,136-140` | ✅ 100% 一致 |
| `mobile_gateway_revoke_device` | `{ clientId }` → `{ ok, revoked }` | `mod.rs:780-789` | `MobileGatewayAPI.ts:321-334` | `desktop_control.rs:20,143-155` | ✅ 100% 一致 |
| `mobile_gateway_disconnect_all` | `{}` → `{ ok, disconnected }` | `mod.rs:795-801` | `MobileGatewayAPI.ts:336-349` | `desktop_control.rs:21,158-163` | ✅ 100% 一致 |
| `mobile-gateway://status-changed` | Event Payload: `MobileGatewayStatus` | `mod.rs:43,384-395` | `MobileGatewayAPI.ts:13,351-355` | `desktop_control.rs:12` | ✅ 100% 一致 |

**字段级核查结论**：
- `TrustedMobileDevice` 6 字段（`clientId`, `clientName`, `pairedAt`, `lastSeenAt`, `online`, `transport: 'lan' | 'relay' | null`）三方完全一致。
- `MobileGatewayStatus` 11 字段（`enabled`, `lanListening`, `lanPort`, `lanUrls`, `relayUrl`, `relayConnected`, `hostId`, `hostName`, `connectedClientIds`, `trustedDevices`, `lastError`）三方完全一致。
- `MobilePairingQrResult` 6 字段（`qrUri`, `qrSvg`, `pairToken`, `expiresAt`, `lanUrls`, `relayUrl`）三方完全一致。

### 2.2 端到端线协议（`docs/mobile/protocol-v1.md` vs `mobile-protocol` vs `packages/flint-mobile-sdk`）

- 14 个 `mobile/v1` JSON-RPC 方法名、5 个事件名（`mobile.chat.delta`, `mobile.chat.turn_state`, `mobile.approval.changed`, `mobile.cockpit.updated`, `mobile.host.heartbeat`）、5 种 Ed25519 规范签名载荷与 HKDF/AES-256-GCM 参数全部对齐。
- **围栏外记录项（不越界修改）**：
  1. `src/web-ui/src/app/scenes/settings/pages/application/MobileGatewaySection.tsx:780` — Relay URL 输入框 placeholder 为 `wss://relay.example.com/mobile/v1`，而 `docs/mobile/protocol-v1.md:133,149` 规范路径为 `wss://relay.example.com/v1/tunnel`（建议在设置页后续迭代中统一 placeholder 示例路径）。
  2. `src/crates/flint/daemon-rpc/src/mobile_gateway/events.rs:283` — `agentic://dialog-turn-cancelled` 映射为 `state: "cancelled"`，而 `packages/flint-mobile-sdk/src/types.ts:590` 类型联合中列举的是 `'aborted'`（带 `(string & {})` 宽容兜底，不会运行时崩溃，但建议后续统一为 `aborted` 或在 TS 联合补上 `'cancelled'`）。
  3. `src/crates/flint/daemon-rpc/src/mobile_gateway/mod.rs:52-89` — `daemon-rpc` 当前在本地重复定义了 `TrustedMobileDevice` / `MobileGatewayStatus` / `MobilePairingQrResult`；现已在 `flint-mobile-protocol` 提供权威 `desktop_control` 模块，后续 `daemon-rpc` 车道可直接切换为 `use flint_mobile_protocol::desktop_control::*` 消除双份定义。

### 2.3 `src/mobile-web` 现状与 `src/apps/mobile` 核查

1. **`src/mobile-web` 已于历史提交 `73208ec0b8`（`chore(slimming): remove unused sibling apps, mobile-web, and design-lab`）被正式下线**：
   - 当前工作区 `src/mobile-web/` 仅残留 6 个未追踪品牌图标 PNG/SVG（`public/brand/*`, `src/assets/*`），不存在任何 React/TS/CSS 源码或 `src/i18n/messages.ts`。
   - **遗留架构失配（围栏外，已记录）**：`scripts/i18n-audit.mjs:28-29,560,649-680` 与 `src/shared/i18n/contract/locales.json` 仍引用已删除的 `src/mobile-web/src/i18n/messages.ts` 和 `src/apps/relay-server/static/homepage`，导致运行 `node scripts/i18n-audit.mjs` 在执行完 Web UI 审计后抛出 `ENOENT: src/mobile-web/src/i18n/messages.ts`。建议在 `scripts/` 与 `src/shared/i18n/contract/` 车道将已退役的 `mobile-web` 与 `relay-static-homepage` surface 从契约清单移除。
2. **现役移动端为 `src/apps/mobile`（Expo React Native）与桌面端设置组件 `MobileGatewaySection.tsx/.scss`（均在围栏外，只读核查记录）**：
   - `src/apps/mobile/app/_layout.tsx:40` 已包 `SafeAreaProvider`，监听 `NetInfo` 与 `AppState` 实现断网感知与切回前台自动重连（`useConnectionStore.ts`）；明暗主题双色表完整定义于 `src/apps/mobile/src/theme/tokens.ts`。
   - `src/web-ui/src/app/scenes/settings/pages/application/MobileGatewaySection.scss:250-256` 已包含 `@media (max-width: 640px)` 窄屏单列回退与完整 design token 变量，无硬编码 hex/rgb。
   - `src/apps/mobile` 目前尚无 i18n 框架，存在 147 行硬编码中文文案（详见第四节清单）。

---

## 三、本车道全部修改文件与精确行号

### 3.1 `src/crates/flint/mobile-protocol`（Rust 协议契约与单测）

| 文件 | 变更内容 |
| :--- | :--- |
| `src/crates/flint/mobile-protocol/src/desktop_control.rs`（新增, L1-L163） | 新增 `docs/mobile/desktop-control-rpc-v1.md` 权威契约 DTO（`TrustedMobileDevice`, `MobileGatewayStatus`, `MobilePairingQrResult`, `MobileGatewayTransport` 及 6 个命令的 Params/Result、命令名常量 `desktop_control_commands::*`、事件名常量 `MOBILE_GATEWAY_STATUS_CHANGED_EVENT`），支持 camelCase 输出与 camelCase/snake_case 双向反序列化、`relayUrl` 省略 vs `null` 区分。 |
| `src/crates/flint/mobile-protocol/src/lib.rs`（L6, L36-L42） | 导出 `pub mod desktop_control;` 及全部桌面控制 DTO/常量。 |
| `src/crates/flint/mobile-protocol/tests/desktop_control_contract.rs`（新增, L1-L197） | 新增 5 个契约序列化/反序列化集成测试，覆盖 6 个命令名、1 个事件名、camelCase/snake_case 别名、`relayUrl: null` 清空语义、QR/Revoke/DisconnectAll 往返及 14 个 `mobile/v1` 方法名对齐断言。 |

### 3.2 `src/web-ui/src/locales/**`（三语字典全量清扫）

| 文件（`en-US` / `zh-CN` / `zh-TW`） | 修复项 |
| :--- | :--- |
| `locales/{en-US,zh-CN,zh-TW}/settings.json` | 补齐 `remoteDevices.actions.close` + `remoteDevices.mobileGateway.*` 共 **69 个缺失 key**（三语）；补齐 `zh-TW` 缺失的 `backupImport.{resetVerified,safeResetFailed,backupReceiptMissing}` **3 个 key**。 |
| `locales/{en-US,zh-CN,zh-TW}/flow-chat.json` | 补齐 `antigravityChip.*` **25 个缺失 key**（三语，含 `{{account}}` 插值对齐）；补齐 `zh-TW` 缺失的 `modelSelector.back` 与 `turnCheckpoint.dealStrip.delegation*` / `openAssistantSession*` **7 个 key**。 |
| `locales/{en-US,zh-CN,zh-TW}/worktrees.json` | 补齐 `switcher.delete.{confirmTitle,confirmMessage,confirmRemove}` **3 个缺失 key**（三语）。 |
| `locales/{zh-CN,zh-TW}/errors.json` | 修复 **22 条** 漏译英文错误文案（`general.copyFailed`、`file.*Failed`、`config.validationError`、`contextMenu.*`、`core.initializationFailed`）。 |
| `locales/{zh-CN,zh-TW}/panels/git.json` | 修复 **28 条** 漏译英文 Git 错误与标题（`commit.unknown`、`settingsView.*`、`errors.*`）；补齐 `zh-TW` 缺失的 **5 个 key**（`init.*`, `errors.{checkoutChanged,historyRefMismatch}`, `confirm.resetOnBranch`）。 |
| `locales/zh-TW/common.json` | 补齐 **5 个缺失 key**（`nav.search.browserAddress`, `nav.workspaces.unavailable.*`）。 |
| `locales/zh-TW/components.json` | 补齐 **37 个缺失 key**（`inspector.*`, `itemsPanel.*`），清理 **7 个已废弃多余 key**（`inspector.{checks,checksClean,checksDirty,extensions,openExtensions,startDev,terminal}`）。 |
| `locales/zh-TW/notifications.json` | 补齐 **2 个缺失 key**（`actions.copy`, `actions.copied`）。 |
| `locales/zh-TW/scenes/profile.json` | 补齐 **13 个缺失 key**（`settings.*`, `chief.actions.*`, `superAgent.mc.*`）。 |
| `locales/zh-TW/scenes/spark.json` | 补齐 **18 个缺失 key**（`card.*`, `library.*`）。 |
| `locales/zh-TW/settings/acp-agents.json` | 补齐 **7 个缺失 key**（`actions.*`, `json.*`）。 |
| `locales/zh-TW/settings/application.json` | 补齐 **27 个缺失 key**（`updates.*`）。 |
| `locales/zh-TW/settings/mcp.json` | 补齐 **10 个缺失 key**（`server.*`, `actions.*`）。 |
| `locales/zh-TW/settings/models.json` | 补齐 **5 个缺失 key**（`actions.retry`, `proxyMovedHint`, `openNetworkProxyPage`, `mediaMovedHint`, `openMediaVoicePage`）。 |
| `locales/zh-TW/settings/runtime.json` | 补齐 **33 个缺失 key**（`computerUse.*`, `executionAdvanced.summary`）。 |

---

## 四、围栏外硬编码 & 审计治理待办清单（严禁越界，供对应车道认领）

### 4.1 Web UI 业务组件硬编码中文（Top 热点，排除注释与 `defaultValue`）

全仓扫描共检出 **76 个文件 / 1,725 行**（其中含 362 行图标目录与 180 行内置技能目录等数据表），以下为高频 UI 业务组件（精确 `file:line`）：

- **Super Agent 场景**（`src/web-ui/src/app/scenes/super-agent/`）：
  - `SuperAgentMissionCanvas.tsx:149`（136 处，任务流模板标题与状态文案）
  - `SuperAgentLivePane.tsx:364`（44 处，错误提示与操作标签）
  - `SuperAgentChiefPane.tsx:229`（43 处，Chief 面板提示语）
  - `superAgentMissionCanvasLayout.ts:212`（38 处，节点状态文案）
  - `SuperAgentMissionsSection.tsx:169`（34 处）
  - `SuperAgentOpsPanel.tsx:286`（33 处）
  - `superAgentViewModel.ts:107`（33 处，相对时间格式化）
  - `SuperAgentPreviewPane.tsx:77`（31 处）
  - `SuperAgentTeamSection.tsx:65`（18 处）
  - `SuperAgentApprovalsSection.tsx:63`（16 处）
  - `SuperAgentTeamStrip.tsx:37`（14 处）
  - `SuperAgentMemorySection.tsx:60`（13 处）
  - `SuperAgentAlertsSection.tsx:63`（12 处）
- **Prism 首页与组件**（`src/web-ui/src/features/prism-suite/`）：
  - `PrismHomeStudio.tsx:67`（36 处，时段问候与引导文案）
  - `PrismWidgetsSettingsCard.tsx:26`（24 处，图标风格/卡片选项标签）
  - `PrismWorkbenchEnhancer.tsx:216`（19 处）
  - `AntigravityQuotaGrid.tsx:43`（15 处，配额周期文案）
  - `PrismPeriodicModelPicker.tsx:641`（14 处）
- **设置 / 语音 / 预览 / 顶栏**：
  - `src/web-ui/src/app/scenes/settings/pages/ai/VoiceInputSettingsSection.tsx:49`（74 处，模型下拉说明）
  - `src/web-ui/src/flow_chat/features/voiceInput/VoiceCorrectionNotice.tsx:11`（30 处，权限与麦克风错误提示）
  - `src/web-ui/src/app/components/SceneTopBar/SuperAgentShellCapsule.tsx:30`（24 处）
  - `src/web-ui/src/features/antigravity/antigravityUsageApi.ts:217`（24 处）
  - `src/web-ui/src/app/components/panels/base/BrowserPreviewPanel.tsx:187`（23 处）
  - `src/web-ui/src/app/scenes/sparks/components/SparkIsland.tsx:65`（16 处）
  - `src/web-ui/src/app/scenes/settings/pages/application/CharacterPacksSettingsSection.tsx:37`（14 处）
  - `src/web-ui/src/features/antigravity/AntigravityAccountSwitcherChip.tsx:61`（12 处，配额重置提示）

### 4.2 `src/apps/mobile`（Expo 移动端）硬编码中文清单（共 15 文件 / 147 行）

- `src/apps/mobile/src/demo/demoClient.ts:44,75,85,110,112`（36 行，演示数据）
- `src/apps/mobile/app/devices.tsx:25,26,28,43,57`（20 行）
- `src/apps/mobile/app/(tabs)/cockpit.tsx:104,117,135,143,144`（15 行）
- `src/apps/mobile/app/pair.tsx:42,63,94,102,112`（14 行）
- `src/apps/mobile/src/components/HostStatusHeader.tsx:27,31,33,35,37`（14 行）
- `src/apps/mobile/app/(tabs)/approvals.tsx:20,22,24,26,64`（10 行）
- `src/apps/mobile/app/(tabs)/chat.tsx:216,226,227,230,258`（9 行）
- `src/apps/mobile/src/components/ApprovalCard.tsx:20,22,24,119,136`（6 行）
- `src/apps/mobile/src/components/JobDetailModal.tsx:125,147,164,196,209`（6 行）
- `src/apps/mobile/src/utils/format.ts:5,6,8,10,12`（5 行）
- `src/apps/mobile/src/components/ChatTurnItem.tsx:55,128,142,145`（4 行）
- `src/apps/mobile/app/(tabs)/_layout.tsx:38,51,71`（3 行）
- `src/apps/mobile/src/components/InlineApprovalBanner.tsx:38,71,84`（3 行）
- `src/apps/mobile/app/index.tsx:17`（1 行）
- `src/apps/mobile/src/store/useConnectionStore.ts:208`（1 行）

### 4.3 `i18n-audit.mjs` 治理脚本基线项（围栏外）

1. `scripts/i18n-literal-fallback-baseline.json`：近期 27 个设置页与组件（如 `MobileGatewaySection.tsx`、`AntigravityLoginModal.tsx`、`RemoteDevicesSettingsPage.tsx`、`BackupImportSettingsPage.tsx` 等）在 `t(key, { defaultValue })` 中携带了字面量 `defaultValue`，且现在所有对应 key 均已写入三语 JSON，后续清理这些冗余 `defaultValue` 即可彻底消除 baseline 告警。
2. `src/shared/i18n/contract/locales.json` 与 `scripts/i18n-audit.mjs`：移除已下线的 `mobile-web` 与 `relay-static-homepage` surface 声明，使 `node scripts/i18n-audit.mjs` 能够完整跑通不因 `ENOENT` 中断。
