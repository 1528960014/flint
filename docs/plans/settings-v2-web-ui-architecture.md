# Flint 现役 `src/web-ui` 设置中心长期重构方案（v2 架构蓝图）

> **状态**：架构规划与交互原型验收阶段（未动业务代码、未提交、未打包）  
> **适用范围**：唯一现役前端 `src/web-ui/` + Rust 后端 `src/crates/contracts/config-contracts/`、`src/crates/flint/daemon-rpc/`  
> **战略定调**：彻底聚焦现役 `src/web-ui/`（已终止 `src/web-ui-next` 路线）；在保持日常发版不中断的前提下，分 4 期渐进替换 5 万行旧设置债，建立对标 Kettu / macOS / Linear 级秩序感、AI 原生闭环且长期不腐烂的设置体系。  
> **合规红线**：本方案吸收了 Kettu 等现代桌面 AI 工作台的**架构与交互思想**（Catalog 单一事实源、一级列表 + 二级钻取子页、即时生效与失焦提交、左栏计数行级搜索、工作区设置独立弹窗、AI 设置三工具），**严禁复制任何 AGPL-3.0 或商业组件库源码**，全部能力在 Flint 现役 `src/web-ui` 与 Rust 内核内独立自研实现。

---

## 1. 现状诊断：为什么修完 12/23 仍然难用且越改越乱？

2026-12-23 的 17 项整改（见 `E:\Desk\小熊交付\Flint设置页整改-20261223\整改说明.md`）在既有目录内堵住了最危险的丢配置与错搜问题，但**五大结构性病灶**并未触及：

| 维度 | 现役 `src/web-ui` 实码体检数据 | 核心后果 |
|---|---|---|
| **导航与信息架构** | `settingsRegistry.ts`（781 行）硬塞 **5 大类 25 页**；1366×768 视口仅能完整看见 16/25 项，1024×640 仅 13/25 项。 | 简单页（网络代理仅 2 个控件）占整页，重型页（模型/MCP/ACP）滚 3 屏；全局配置与工作区配置、运行态运维工具混作一团。 |
| **上帝文件与样式碎片** | `src/app/scenes/settings/` 累计 **149 个生产文件 / 36,175 行**（含 29 个 SCSS 共 6,796 行），外加 `infrastructure/config/` ~15,000 行；其中 `ModelSettingsPage.tsx` **单组件 4,579 行 + 2,613 行 SCSS**，`McpSettingsPage.tsx` 1,588 行 + `McpToolsConfig.tsx` 1,686 行，`AcpAgentsConfig.tsx` 2,217 行。 | 弹窗套弹窗（设置浮层里再弹模型编辑巨弹窗）、各页自造表格/卡片/胶囊按钮，视觉密度与对齐永远无法统一。 |
| **前后端无配置契约** | Rust `config-contracts/src/types.rs` 4,735 行，但 `daemon-rpc/src/config.rs` 只有裸 `get_config` / `get_configs` / `set_config` / `reset_config`——缺多键原子 `patch`、缺 Schema 元数据、缺统一 OS 凭据库。 | 范围/默认值/回退值在 Rust 与前端两处漂移；搜索靠 781 行手写词表打地鼠；多字段写入失败后无法原子回滚。 |
| **保存语义分裂** | 25 页直连十几种 API，仅 10 处接 `settingsDraftRegistry`；同一页面内混用“大黑保存按钮 + 改完即生效 + 改完需重启”。 | 用户无法建立统一心智模型，极易触发慢回包覆写、切页丢草稿、写一半假恢复。 |
| **AI 能力名存实亡** | 页头“让 AI 帮我配”按钮只是向聊天输入框填一段提示词，AI 既读不到结构化设置目录，也不能安全地帮用户定位或修改设置。 | 缺乏 AI 原生桌面软件应有的“说一句就能改设置 / 直达高亮行”体验。 |

---

## 2. 六大架构支柱（目标态设计）

```mermaid
flowchart TB
    subgraph Rust["Rust 后端权威层 (config-contracts + daemon-rpc)"]
        SCHEMA["config.describe / Schema 元数据"]
        PATCH["config.patch (多键原子 + revision 乐观锁)"]
        SECRETS["secrets.* (OS 凭据库 + 诚实状态)"]
        HEALTH["config.health (磁盘健康 + 运行结构)"]
        AITOOLS["Agent 三工具: find_settings / open_settings / change_settings"]
    end

    subgraph Catalog["前端单一事实源 (src/app/scenes/settings/catalog/)"]
        CAT["FLINT_SETTINGS_CATALOG (Row 元数据 + 读写器 + 平台能力 + 关键词)"]
        COMP["pagesComposer.ts (业务行集合 -> 3 段 14 项 + 二级钻取子页 + 旧锚点重定向)"]
    end

    subgraph Engine["统一渲染与保存引擎"]
        PRIM["4 积木原语: PageHeader / RowGroup / Row / DrillRow + SubPage"]
        APPLY["useSettingsApply (即时生效 + 控件旁内联报错)"]
        BLUR["useBlurCommitDraft (Enter/失焦提交 + Esc 撤销 + IME 安全)"]
        SEARCH["行级实时搜索 (左栏计数降暗 + 右侧分组命中卡 + 1.2s 闪光定位)"]
    end

    subgraph Surfaces["两套清爽设置表面"]
        GLOBAL["全局设置居中浮层 (3 段 14 项 + 原地 SubPage 钻取)"]
        WORKSPACE["独立工作区设置弹窗 (常规 / 目录 / Git & Worktree / MCP / Hooks)"]
    end

    SCHEMA --> CAT
    PATCH --> APPLY
    PATCH --> BLUR
    SECRETS --> CAT
    HEALTH --> CAT
    CAT --> COMP
    CAT --> SEARCH
    CAT -. "共享契约 ID" .-> AITOOLS
    COMP --> PRIM
    PRIM --> GLOBAL
    PRIM --> WORKSPACE
```

### 支柱 1：建立 `Flint Settings Catalog` 单一事实源

**核心铁律：设置页上不允许存在脱离 Catalog 的“野生行”。**

每个配置行在 `src/web-ui/src/app/scenes/settings/catalog/` 中登记一条强类型元数据（与 Rust 后端配置键一一映射）：

```ts
export type SettingRowKind =
  | 'switch'   // 布尔开关：即时生效
  | 'choice'   // 分段器/下拉枚举：即时生效
  | 'number'   // 数值输入：失焦/Enter 提交，Esc 撤销
  | 'text'     // 文本输入：失焦/Enter 提交，Esc 撤销
  | 'secret'   // 敏感凭据：仅暴露 configured/not_configured/unavailable，走独立弹层修改
  | 'drill'    // 钻取行（ItemRow）：展示当前摘要/计数 + 右箭头，点入二级 SubPage
  | 'action'   // 显式动作（测试连接、导出备份、清理快照、重置）
  | 'info';    // 只读运行态/路径行（带复制/在资源管理器打开）

export type SettingApplyPolicy = 'immediate' | 'next_session' | 'restart_required';
export type SettingAiAccess = 'read' | 'change' | 'confirm' | 'open_only';

export interface SettingCatalogEntry {
  id: string;                        // 稳定唯一键，如 'ai.stream.ttft_timeout'
  configPath?: string;               // 对应 daemon 配置路径
  kind: SettingRowKind;
  applyPolicy: SettingApplyPolicy;
  aiAccess: SettingAiAccess;         // 决定 AI 工具能否直改、需弹窗确认、还是仅定位打开
  platforms?: readonly ('windows' | 'macos' | 'linux')[];
  titleKey: string;                  // i18n 主标题键
  descriptionKey?: string;           // 可选单行精简说明（禁止大段字墙）
  aliases: readonly string[];        // 中英文与习惯叫法（如 ['TTFT', '首包超时', '首字节']）
  constraints?: {
    min?: number;
    max?: number;
    integer?: boolean;
    options?: readonly string[];
  };
}
```

**直接收益**：
1. **搜索永不漏项**：搜索引擎直接遍历所有已组装页面（含通过 `searchOnly` 索引的二级子页行）的真实渲染行，零手写词表维护成本；
2. **平台自动裁切**：例如仅 macOS 存在的菜单栏/权限项在 Windows 上自动不渲染、不进搜索、不对 AI 暴露；
3. **AI 设置三工具同源**：AI 查到的每一行 ID、当前值、可选范围和权限级别与 UI 100% 一致。

---

### 支柱 2：信息架构重排——3 段 14 项 + 二级钻取 + 独立「工作区设置弹窗」

#### 2.1 先拆出「工作区设置弹窗（Workspace Settings Dialog）」
原 `development.workspace` 里的项目级配置（文件编码、换行符、工作区忽略搜索、Git 署名、Worktree 隔离、项目级 Hooks 与项目级 MCP 覆盖）从全局设置请出，在侧栏工作区右键/齿轮图标就地打开轻量 5 页弹窗（常规 / 关联目录 / Git 与 Worktree / 项目 MCP / 项目 Hooks），所有改动即时生效。

#### 2.2 全局设置居中浮层：3 段 14 项（零臃肿分类大标题，用 `0.5px` 发丝线自然分区）

左栏宽度 `228px`，顶部固定标题 + 常驻搜索框（`Ctrl+F`），列表区用极细发丝线分成 3 个语义段；当存在远端/伴侣主机作用域时，在第一段与第二段之间平滑插入主机作用域选择器。

| 分段 | 新版导航 ID | 中文名 | 收编内容与主界面形态 | 二级钻取子页（`DrillRow -> SubPage`） |
|---|---|---|---|---|
| **第一段 · 客户端体验** | `general` | 常规 | 语言、开机自启、防休眠、关闭窗口行为、桌面通知 | — |
| | `appearance` | 外观 | 皮肤预设（Paper/Obsidian/Prism 瓷砖）、字号与字体、对话宽度、推理强度动效、**侧栏样式迷你图预览** | 侧栏固定与排序、皮肤包与角色体系、桌面卡片 |
| | `chat-input` | 会话与输入 | 默认 Harness 模式、发送键行为、划词工具栏、自动生成标题、上下文压缩、Btw 侧问模型 | **快捷键自定义**（完整快捷键表） |
| | `connectivity` | 网络与连接 | 网络代理（开关 + URL 失焦提交 + 校验） | **代理认证凭据弹窗**、**微信连接**、**手机远控网关**、**SSH 远端主机** |
| **第二段 · AI 与主机能力** | `models` | 模型与供应商 | 场景默认路由（主力/视觉/侧问/标题）、**供应商列表（每行 1 个供应商）**、紧凑模型池入口、流式超时（TTFT/空闲） | **单个供应商详情子页**（连接/测试/模型开关/删除）、**订阅账号池子页**、**模型池筛选子页** |
| | `media` | 语音与图像 | 语音输入（STT）默认引擎与快捷键、图像生成默认模型 | 语音服务详情、图像服务供应商配置 |
| | `memory` | 记忆 | 记忆生成开关、记忆召回开关、向量嵌入配置 | 向量模型详情、跳转「记忆工作台」一级场景 |
| | `orchestration` | 编排与执行 | 单任务最大推理轮次、子代理最大并发、Chief 总控开关/引擎/模型/并发/巡检冷却 | **子代理模型分配子页** |
| | `permissions` | 权限与安全 | 全局权限预设（默认询问 / 智能审批 / 完全访问）、对话栏显示开关、审批超时、Hooks 安全开关 | **自动审批决策模型子页**、**全局允许/拒绝规则子页** |
| | `devtools` | 开发工具 | 编辑器（字号/缩进/自动换行/缩略图/自动保存）+ 终端（Shell/字号/光标/缓冲行数）两卡片同页 | 编辑器高级项折叠区 |
| | `tools` | 工具与扩展 | 网页搜索默认引擎、MCP 服务概览、外部智能体 ACP 概览、浏览器与桌面控制、自动化 | **MCP 服务列表与单服务详情子页**、**外部智能体 ACP（本机/账号池/SSH/JSON）子页**、**网页搜索与凭据子页**、**浏览器/桌面控制子页**、**快捷动作与 Hooks 子页**、**本地模块与插件子页** |
| | `storage` | 数据与存储 | 存储空间概览（快照清理/打开数据目录）、用量显示偏好、配置校验与导入/导出/重置 | **已归档会话子页**（搜索/筛选/恢复/删除） |
| **第三段 · 系统** | `diagnostics` | 诊断与日志 | 日志等级、报文追踪开关、一键导出脱敏诊断包 | — |
| | `updates-about` | 更新与关于 | 当前版本、更新通道（稳定/预览）、检查更新与镜像回退状态、版本与许可信息 | — |

#### 2.3 现役 25 页 + 27 锚点向后兼容映射表（零破坏深链）

通过 `pagesComposer.ts` 统一维护 `LEGACY_DESTINATION_REDIRECTS`，确保外部代码调用旧 `openPage('ai.models', { sectionId: 'stream-timeouts' })` 等全部无缝落地并高亮对应行：

| 现役旧 `pageId` | 新目标 `(pageId, subPageId?, rowId?)` | 现役旧 `pageId` | 新目标 `(pageId, subPageId?, rowId?)` |
|---|---|---|---|
| `application.general` | `general`（`#updates` → `updates-about`） | `development.terminal` | `devtools`（定位终端组） |
| `application.appearance` | `appearance`（`#sidebar-navigation`/`#desktop-cards` → 对应子页） | `development.workspace` | 唤起独立「工作区设置弹窗」（无活动工作区则提示） |
| `application.input` | `chat-input`（`#shortcuts` → `shortcuts` 子页） | `tools.mcp` | `tools` → `mcp` 子页 |
| `application.network` | `connectivity`（定位代理组） | `tools.web-search` | `tools` → `web-search` 子页 |
| `application.remote` | `connectivity`（`#weixin` → `weixin` 子页） | `tools.desktop-control` | `tools` → `desktop-control` 子页 |
| `ai.models` | `models`（`#stream-timeouts` → 定位超时行） | `tools.external-agents` | `tools` → `acp` 子页（保留 `local/accounts/ssh/json` 视图） |
| `ai.media` | `media` | `tools.automation` | `tools` → `automation` 子页 |
| `ai.session` | `chat-input`（`#compaction`/`#btw` 定位行） | `tools.modules` | `tools` → `modules` 子页 |
| `ai.memory` | `memory`（`#vector` 定位行） | `data.usage` | `storage`（定位用量偏好 + 跳转首页概览） |
| `ai.execution` | `orchestration`（`#chief`/`#execution-budget`/`#subagents` 定位行） | `data.storage` | `storage` |
| `ai.permissions` | `permissions` | `data.backup` | `storage`（定位备份与重置组） |
| `development.editor` | `devtools`（定位编辑器组） | `data.archived` | `storage` → `archived-sessions` 子页 |
| — | — | `data.diagnostics` | `diagnostics` |

---

### 支柱 3：统一视觉与交互语法（4 个标准积木 + 丝滑搜索体验）

完全遵循 `flint-design-language-v1.md` 与 `flintCraft.css` 的 Paper / Obsidian 材质规范，在 `src/web-ui/src/infrastructure/config/components/v2/` 沉淀 4 个干净原语：

1. **`SettingsPageHeader`**：页标题（`20px / 600`）+ 最多 1 行精简说明（`13px` muted，绝不重复堆砌）+ 可选右侧轻动作（如“让 AI 帮我配”按钮）。
2. **`SettingsRowGroup`**：分组标签（`12.5px / 600` + 可选 `· N` 计数 + 右端小动作）+ 单张柔和圆角卡片（`12px` radius、`1px` / 2dppx `0.5px` 发丝线、`--flint-shadow-card`）+ 卡片内行间发丝线 + **指针微滑动高亮层（Glide Hover，仅用 `transform/opacity` 合成层动画）** + 可选卡片底部 1 行灰字注记。
3. **`SettingsRow`**：左列标题 + 极简辅助说明（复杂解释收敛进 `?` Tooltip，终结字墙）；右列严格 3 档控件宽度（Switch / 紧凑分段器与下拉 `140–180px` / 输入框 `200–240px`）；支持 `data-setting-row={id}` 供搜索定位与 **1.2s 暖琥珀呼吸闪光高亮**。
4. **`SettingsDrillRow` + `SettingsSubPage`**：
   - `SettingsDrillRow`：左侧 `32×32` 圆角图标槽 + 主标题 + 单行状态摘要（如 `已连接 · 12 个模型`、`3 条规则`）+ 右侧轻量状态点/计数 + `ChevronRight`；
   - `SettingsSubPage`：右侧内容区原地推入（`180ms` 轻微右滑淡入），顶部 `< 返回上级页名`，按 **`Esc` 优先返回上级列表，再按才关闭设置浮层**；退回上级列表时自动 `scrollIntoView({ block: 'center' })` 并恢复焦点到刚才点击的 `SettingsDrillRow`。

**行级实时搜索交互规范**：
- 打开设置浮层后按 `Ctrl+F`（macOS `Cmd+F`）立刻聚焦左侧搜索框；
- 输入关键词时：
  - 左栏 14 项保留原位，有命中的项右侧浮出等宽数字计数徽章，0 命中项淡化为 `opacity: 0.42`（仍可点击退出搜索并切过去）；
  - 右侧切换为「搜索结果」，按所属页面分组卡片展示命中行（标题与描述命中片段高亮，超长描述围绕关键词自动前后截断）；
  - 点击任意结果行 → 清空搜索 → 切到对应页（如在二级子页内则自动钻入该子页）→ 滚动居中 → 触发 `1200ms` 琥珀色闪光定位并聚焦控件。

---

### 支柱 4：全站统一保存引擎（终结“到处点保存”与状态分裂）

在 `src/web-ui/src/app/scenes/settings/hooks/` 沉淀两套通用 Hook，全设置中心强制二选一：

1. **`useSettingsApply(configPath | patchFn)`（即时生效）**
   - 适用于所有 **Switch、SegmentedControl、Select**；
   - 交互：乐观更新 UI → 发起 `config.patch`（带 `expectedRevision`）→ 成功后在行尾显示极轻 `已保存 · 下次会话生效`（2 秒后淡出）→ 若失败则自动回滚至上一次权威值，并在**该控件正下方**显示紧贴行的红字内联错误（带“重试”轻链接），不弹全屏大弹窗。
2. **`useBlurCommitDraft({ value, validate, onCommit })`（失焦/回车提交，Esc 撤销）**
   - 适用于所有 **文本、数字、URL 输入框**（如代理地址、最大推理轮次、流式超时、巡检冷却时间）；
   - 交互：聚焦时进入本地草稿态（并自动忽略无关后台刷新，防止编辑被冲掉）→ 按 `Enter` 或失焦时校验并原子提交（无效值保留草稿并在行内报错，不发请求）→ 按 `Esc`（非中文输入法 `isComposing` 时）一键回滚为已保存值且阻止冒泡不关设置浮层；
   - 离开设置或切页时如仍有未失焦的脏输入，触发一次自动校验提交或统一离开确认。
3. **显式多字段弹窗（仅限高复杂/凭据动作）**
   - 新增供应商、更新 API Key、修改代理认证、高级 JSON 编辑器等，用居中轻量二级弹层承载，自带独立校验、保存中锁态与未保存关闭守卫。

---

### 支柱 5：重型巨兽拆解方案（重点解剖 4,579 行 `ModelSettingsPage.tsx`）

现役 `ModelSettingsPage.tsx`（4,579 行）+ `ModelSettingsPage.scss`（2,613 行）拆解为 `pages/models/` 下 **9 个单文件 ≤350 行**的自治模块，彻底消灭“弹窗套弹窗 + 3 个内嵌 Tab + 胶囊堆砌”：

```text
src/web-ui/src/app/scenes/settings/pages/models/
├── ModelsOverviewSection.tsx        # 主页组装（≤220 行）：默认路由卡 + 供应商列表 + 模型池入口 + 流式超时
├── DefaultRoutingGroup.tsx          # 场景默认模型路由（主力 / 视觉 / 侧问 / 标题），即时生效
├── ProviderListGroup.tsx            # API & 网关 + 订阅来源的统一紧凑 DrillRow 列表 + 「添加供应商」按钮
├── ProviderDetailSubPage.tsx        # 单个供应商二级子页（顶部 Hero 状态 + 连接区 + 模型开关列表 + 更多菜单）
├── ProviderDialogs.tsx              # 紧凑二级弹层：添加供应商 / 更新 API Key / 编辑自定义端点 / 删除确认
├── ModelPoolSubPage.tsx             # 完整模型池筛选子页（搜索 + 能力/供应商筛选 + 紧凑单行列表）
├── SubscriptionAccountsSubPage.tsx  # 订阅账号池与渠道同步子页
├── StreamTimeoutsGroup.tsx          # TTFT & 空闲超时（useBlurCommitDraft + 原子 patch，干掉大黑保存栏）
└── modelsSettingsState.ts           # 纯数据整理、分组与连接测试状态机
```

同样策略应用于另外三座大山：
- **`tools/mcp/`**：主列表为紧凑 `DrillRow`（状态绿/灰/红点 + 传输方式 + 工具数 + 启用开关 + `>`），点入 `McpServerSubPage` 编辑参数/环境变量/查看 Tools 列表/OAuth 重登；高级 JSON 仅作页头次动作。逐步退役 1,686 行的 `McpToolsConfig.tsx`。
- **`tools/acp/`**：拆解 2,217 行的 `AcpAgentsConfig.tsx` 为 `AcpOverviewSubPage`（各 CLI 客户端列表）→ `AcpClientDetailSubPage`（路径、探测状态、环境变量、账号池、SSH 映射）。
- **`permissions/`**：主页面仅留 1 张策略选择卡（默认询问 / 智能审批 / 完全访问）+ 2 个常规开关 + 2 条 `DrillRow`（`自动审批决策模型`、`全局工具规则 · N 条`），点入独立子页管理。

---

### 支柱 6：Rust 后端配置契约补齐 + AI 设置三工具

在 `src/crates/contracts/config-contracts/` 与 `src/crates/flint/daemon-rpc/src/config.rs` 新增 4 组 RPC（向后兼容旧 `get_config`/`set_config`）：

1. **`config.patch`**：
   - 入参：`{ expected_revision?: u64, ops: [{ path: string, op: "set" | "unset", value?: Json }] }`
   - 行为：同一事务校验全部字段范围与依赖 → 原子写入落盘 → 广播单次变更事件 → 返回 `{ revision, effective_values, apply_policies }`；任何一项校验失败整体拒绝并返回按 `path` 索引的字段错误。
2. **`config.describe`**：
   - 返回权威配置描述符（默认值、有效值、值来源 `default|global|workspace|env`、数值范围、生效策略），前端范围校验与默认值展示以此为唯一真相。
3. **`secrets.status` / `secrets.set` / `secrets.clear`**：
   - 统一收口网页搜索 Key、审批模型 Key、代理认证、供应商 API Key 到 OS 凭据库（Windows Credential Manager / macOS Keychain），返回 `{ state: "configured" | "not_configured" | "unavailable", storage: "os_keychain" | "protected_file" }`，前端如实展示，彻底消除虚假加密承诺。
4. **`config.health`**：
   - 明确拆分为 `disk_file`（存在/可读/JSON 合法性）与 `runtime_schema`（结构错误与警告清单），直接服务于“数据与存储 → 配置校验”。
5. **Agent 原生设置工具（`find_settings` / `open_settings` / `change_settings`）**：
   - `find_settings(query?)`：按与 UI 相同的分词规则检索 Catalog，返回行 ID、位置、当前值、可选值、AI 权限（凭据仅返“已配置/未配置”，绝不泄露明文）；
   - `open_settings(rowId)`：通过 daemon 事件通知桌面端直接打开设置浮层、跳转目标页/子页并闪光高亮该行；
   - `change_settings(changes[])`：按 `aiAccess` 策略分级执行——普通偏好走 `config.patch` 原子应用并在对话留「撤销」按钮；涉及权限放宽等安全边界强制弹出交互确认卡；凭据/破坏性动作自动降级为调用 `open_settings`。

---

## 3. 分阶段落地路线图（Wave 1 → Wave 4）

> **构建与验证纪律**：所有 `tsc`、`vitest`、`cargo test`、视觉/色彩/动效/三语审计全部通过 `job_start` 在 `gpu05` 后台执行，严禁在本机跑重型编译与测试；每期结束后先走查确认，不自动 commit / push / 打包。

| 波次 | 预计周期 | 核心交付 | 验收标准（DoD） |
|---|---|---|---|
| **Wave 1：骨架、原语与真·搜索** | 1 周 | ① 落地 `v2` 4 积木原语（含 `SettingsDrillRow`/`SettingsSubPage`/Glide Hover）；<br>② 落地 `useSettingsApply` + `useBlurCommitDraft`；<br>③ 落地 `FLINT_SETTINGS_CATALOG` 与 `pagesComposer`（3 段 14 项 + 旧锚点重定向）；<br>④ 升级 `SettingsNav` 为左栏计数降暗 + 右侧分组命中卡 + 1.2s 跳行闪光；<br>⑤ 先迁 `general`、`appearance`（含侧栏缩略图）、`connectivity` 代理作为标杆示范页。 | 1366×768 左栏 14 项清晰无溢出；`Ctrl+F` 86 组审查词 100% 精准落点并闪光；`Esc` 逐层退栈兼容 IME；`gpu05` 门禁全绿。 |
| **Wave 2：拆解三座巨兽页面** | 1.5–2 周 | ① 拆碎 4,579 行 `ModelSettingsPage.tsx` 为 `pages/models/` 9 个小模块（供应商列表 → 详情子页）；<br>② 改造 `MCP` 与 `ACP` 为列表 + 详情子页；<br>③ 改造 `permissions`、`orchestration`、`connectivity`（微信/手机网关/SSH 子页），全面切换即时生效/失焦提交。 | 新增/改造单文件均 ≤350 行；主页面零大黑保存按钮；消灭模型编辑“弹窗套弹窗”；慢回包/刷新/失败回滚黄金测试全绿。 |
| **Wave 3：Rust 契约底座 + AI 三工具** | 1–2 周 | ① Rust 落地 `config.patch`、`config.describe`、`config.health`、`secrets.*`；<br>② 前端 Hook 全面切换原子 `config.patch` 与诚实凭据状态；<br>③ 落地 `find_settings` / `open_settings` / `change_settings` 并升级页头“让 AI 帮我配”为设置内嵌/真闭环体验。 | 模拟“改两项超时第二项失败”原子回滚；模拟外部破坏 `config.json` 准确报磁盘损坏；对话一句话改代理/定位微信扫码行端到端跑通。 |
| **Wave 4：工作区设置弹窗 + 清仓与门禁** | 1 周 | ① 拆出独立「工作区设置弹窗」；<br>② 收口 `devtools`、`media`、`memory`、`storage`（归档子页）、`diagnostics`、`updates-about`；<br>③ 删除已废弃的旧 `McpToolsConfig.tsx`、`AcpAgentsConfig.tsx` 与旧搜索词表；<br>④ 上线 6 条防腐烂 CI 门禁。 | 设置目录总代码量从 ~51,000 行压降至 ~14,000 行以内；全量 14 项实机 Electron 浅/深/窄窗验收通过。 |

---

## 4. 防腐烂 CI 硬门禁（落入 `gpu05` 校验流水线）

1. **顶级导航数量门禁**：全局设置顶级导航项 **≤ 15 项**（新增顶级入口必须走架构评审，优先以 `DrillRow` 子页收敛）。
2. **单文件行数门禁**：`src/app/scenes/settings/` 下新增及重构后的非测试源码单文件 **≤ 350 行**（彻底杜绝第二个 4,579 行巨石）。
3. **Catalog 零野生行门禁**：所有 `SettingsRow` / `SettingsDrillRow` 必须绑定 `FLINT_SETTINGS_CATALOG` 中已注册的 `settingId`，否则类型检查与静态审计直接失败。
4. **全量行级搜索契约测试**：自动遍历 Catalog 全量条目，验证每条均能被中英文标题与别名命中、且存在有效跳转目标。
5. **零裸色与零原生 `<select>` 门禁**：沿用 `theme:color-audit`、`motion:audit:check`、`i18n:audit`，严禁裸 `#hex`/`rgb()`、严禁原生 `<select>`、严禁动画 `width/height`。
6. **通用事务状态机回归套件**：`useSettingsApply` 与 `useBlurCommitDraft` 强制覆盖“慢回包不覆写、并发刷新保草稿、失败回滚报错、中文 IME 回车/Esc 安全、二级子页 Esc 退栈与焦点恢复”。
