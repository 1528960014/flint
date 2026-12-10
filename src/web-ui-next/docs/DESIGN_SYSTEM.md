# Flint web-ui-next 设计系统 · 施工蓝图

**阶段 1：研究与契约，不是组件已发布清单。** 阶段 2 补底座与原语，阶段 3 由各页面车道逐个接入。判断一条设计是否成立，先关掉所有动画、切到另一套皮肤，再只用键盘完成同一操作：内容层级、选中项和下一步仍须清楚。

## 1. 底座与现场依据

**用 shadcn 的组织方法，不搬它的依赖树或调色板。** 组件源码归本包所有；交互由原生 HTML 或 **`@base-ui/react`** 负责，视觉由 Tailwind v4 消费 Flint token，图标用 Lucide。**不装、不导入、不间接抄入 `@radix-ui/*`**（也不经聚合包 `radix-ui` 绕行）。不用旧前端组件，不执行会覆盖本地文件的 CLI/registry 安装。标准不是「长得像示例」，是调用方可以替换一个部件而不用重写焦点、皮肤或键盘逻辑。

| 审查入口（相对本包） | 已有事实 → 施工影响 |
|---|---|
| [package.json](../package.json) | 声明 React / DOM `^19.2.0`、`@base-ui/react ^1.9.0`、Tailwind `~4.2.4`、`lucide-react ^0.560.0`、`clsx`、`tailwind-merge`、`colorjs.io`。这是声明范围，不是锁文件实测。现有依赖足够；不为 variant、命令面板、Toast 或七种动效另加运行时。 |
| [primitives/index.ts](../src/ui/primitives/index.ts)、[ui/index.ts](../src/ui/index.ts) | 十个家族，不是十个导出符号。前者还导出部件、类型和 `cn`；后者透出 primitives / layout / feedback。Button、Input 是原生元素；其余八个家族使用 Base UI。`cn` 已经是 `twMerge(clsx(...))`。本次审查的原语尚未形成统一 `data-slot`；`src/ui/motion` 是拟建目录，不是假定存在的入口。 |
| [tailwind.css](../src/tokens/tailwind.css)、[skinRoles.ts](../src/tokens/skin/skinRoles.ts)、[skinProjector.ts](../src/tokens/skin/skinProjector.ts) | 预加载变量先为部分角色兜底，投影器再写根节点。以 `SKIN_ROLES` 与测试为准：**21** 个色彩角色（含 `selection`），不是另建一套「shadcn 颜色」。字体、hairline、scrim、时长不是皮肤颜色角色。 |
| [builtinSkins.ts](../src/tokens/skin/builtinSkins.ts)、[skinParser.ts](../src/tokens/skin/skinParser.ts) | 白名单内注册的内置皮肤只有 Paper、Obsidian；各自有另一模式的 variant（Paper 的 dark 取 Obsidian 色表，Obsidian 的 light 取 Paper 色表）。未见 Prism 注册或其色表。Prism 浅/深是本蓝图的**接入与验收对象**，不虚构 ID、常量、颜色或已测结果。 |
| [AppShell](../src/shell/AppShell.tsx)、[SidebarFrame](../src/ui/layout/SidebarFrame.tsx)、[SplitPane](../src/ui/layout/SplitPane.tsx)、[ModalShell](../src/ui/layout/ModalShell.tsx) | 已有标题栏 + 可折叠侧栏 + 主槽 + 可选右槽；设置是 Kettu **居中模态**，不是占用右槽的页面。右侧预览走既有只读槽。壳层现有 toast 为 `aria-live` 容器里的一组按钮；侧栏有原生筛选框、归档折叠。这些是以后迁移的具体入口，不是新增一套全局状态的理由。 |
| [motion.css](../src/tokens/motion.css)、[fonts.css](../src/tokens/fonts.css) | 已有两条曲线、三档时长、模态/弹层关键帧、系统和应用两种减动效入口；字体已有按语言的 CJK 字重/基线处理。不要在页面覆盖全局字体或再造动画时间轴。 |

### 源码入仓与公共 API

- 页面组装 `@/ui` 或 `@/ui/primitives` 的具名导出；布局用 layout，反馈用 feedback。`src/ui/motion` 只负责表现，不直接监听业务 store；页面传语义状态（如 `thinking`），不传一串颜色、计时器或 DOM 选择器。
- 一件原语一个归属模块，复杂交互拆 `Root/Trigger/Content/Item` 等职责，**公共名仍扁平**（`Menu`、`MenuTrigger`，不是强迫改成 `Menu.Root`）。在 `src/ui/primitives/index.ts` 显式 `export` / `export type`，继续由 `src/ui/index.ts` 透出。新增 X 导出 `XProps`；有独立参数的公共部件导出其 `XPartProps`。不使用 default export。
- 不删除/改名原路径、类型、Base 别名支持的 props、既有默认值、回调参数、`className` 落点或受控/非受控行为；旧调用无需传任何新必填项。`Select.tsx` 的模块级 `SelectChildren` 也保留（非 barrel 导出）。不能用上游新版的 `default/destructive/outline` 等名替换 Flint 的 `primary/danger/secondary`。
- 对实际 DOM 加稳定、全包唯一语义的 kebab-case `data-slot` 名（同类 item 可重复）；用于样式、测试与皮肤定点，不含业务 ID、序号、状态。Provider、无 DOM 的 Root 和 Portal 不为挂 slot 造 div。有 DOM 的多个部件分别命名。`data-variant` / `data-size` 表达外观；开合、选中、高亮和禁用沿用 Base 实际的 `data-*` / 原生 `aria-*`，不用 Radix 的 `data-state` 假设。
- `variant` 表意图，`size` 表密度，有限字面量映射到**静态完整**的 Tailwind 类；`tone` 只用于状态语义。合并顺序 `cn(base, variantMap[variant], sizeMap[size], className)`，不拼动态类名，不引入 CVA。布局覆盖不能拿掉可见焦点。部件原本支持的状态函数式 `className` 要先按 Base state 求值再合并。
- 交互宿主只有一个：Base `render` 组合到原生或能接收/转发 ref、events、ARIA、`className` 的 Flint 部件；按 React 19 把 ref 送到真实节点。不要发明 `asChild`、嵌套 button、覆写 Base 的事件或丢掉调用方处理器。升级直通别名时保留其完整 Base 类型/泛型及静态能力；只为 slot 包一层不得收窄 API。
- 例（阶段 2 组合回归）：`<MenuTrigger render={<Button size="sm" variant="ghost" />}>会话操作</MenuTrigger>`；`MenuContent align="end"` 内放 `MenuItem`。DOM 应只有一个有名字的触发按钮；键盘打开、选择/取消、焦点返回都由同一组部件处理。

## 2. 皮肤是数据，页面只认角色

投影链：`parseSkin`（Flint / T3 / VS Code；Color.js 校验/解析颜色）→ `resolveSkinMode`（有请求模式的 variant 才随模式切换，否则取 skin.appearance）→ `resolveSkinColors`（该模式内置底色 → 与 appearance 同向时的 skin.colors → 对应 variant）→ `projectSkinToDocument` → 根节点 `--flint-*` → Tailwind `@theme inline` 的 `--color-*` → 工具类。根节点写 `data-flint-skin`（skin.name）、`data-color-scheme`、`style.colorScheme`；部分旧变量仅作启动兼容镜像。自定义 CSS 仍经 sanitizer，不在页面直注。Portal 在同一 document 根下继承；不要靠某个页面祖先的 `.dark` 或皮肤名分流。

下表同一格内按顺序一一对应；工具类已经存在，不需在组件里解构 skin 对象。

| 角色 | 真实 CSS 变量 | 消费位置 / 示例 |
|---|---|---|
| canvas / sidebar | `--flint-canvas` / `--flint-sidebar` | 主工作区 `bg-canvas`；导航、标题栏 `bg-sidebar` |
| surface / surfaceElevated | `--flint-surface` / `--flint-surface-elevated` | 右预览、控件面 `bg-surface`；菜单/模态 `bg-surface-elevated` |
| text / textMuted | `--flint-text` / `--flint-text-muted` | 正文 `text-text`；说明 `text-text-muted`，非禁用文字不要随意再降透明度 |
| border / borderStrong | `--flint-border` / `--flint-border-strong` | 装饰分界 `border-border`；需加强的边界 `border-border-strong`（不是自动合格的焦点色） |
| accent / accentForeground | `--flint-accent` / `--flint-accent-fg` | 主操作 `bg-accent text-accent-fg`；选中还要有标记/字重或位置，不只换色 |
| messageSurface / userMessageSurface | `--flint-msg-surface` / `--flint-user-msg-surface` | 回复 `bg-msg-surface`；用户消息 `bg-user-msg-surface` |
| codeBackground / codeBorder | `--flint-code-bg` / `--flint-code-border` | `bg-code-bg border-code-border`；Shiki 同源，不随页面硬切主题 |
| terminalBackground / terminalForeground | `--flint-term-bg` / `--flint-term-fg` | `bg-term-bg text-term-fg`；终端与正文背景不可混用 |
| selection | `--flint-selection` | `::selection` 搭 `--flint-text`；工具类 `bg-selection`，不冒充关键按钮底色 |
| success / warning / danger / info | `--flint-success` / `--flint-warning` / `--flint-danger` / `--flint-info` | `text-success`、`text-warning`、`text-danger`、`text-info` 配文字/图标；浅 tint 只作陪衬 |

**冷灰是层级参考，不是强制色值。** 中性冷灰方案应在皮肤的 canvas/sidebar/surface/surfaceElevated 中定色：侧栏微灰、画布最安静、浮层有清晰边界；不要给 Paper 的暖纸色或 Obsidian 的深暖灰罩一层固定 slate。Prism 有浅/深输入时走同一 21-role 投影，允许 accent 随皮肤变化。缺色按上述解析顺序回退，不靠 `bg-white`、`text-black`、`dark:invert` 或散落的 hex 修补。

**对比度是配对结果，不是 token 名的保证。** 以下为内置色表的静态计算（前景按标明的 alpha 合成在指定不透明背景上，再以 sRGB 相对亮度算 WCAG 比值；不是 Electron 截图实测）：

| 前景 / 背景 | Paper · light | Obsidian · dark | 施工判断 |
|---|---:|---:|---|
| text / canvas | 15.55:1 | 14.02:1 | 正文基线 |
| textMuted / canvas | 7.14:1 | 6.96:1 | 次文案不必靠低 opacity 营造层级 |
| accentForeground / accent | 6.10:1 | 7.97:1 | 成对使用；不能假定白字适配另一皮肤 |
| textMuted **70%** / surface | 3.37:1 | 3.96:1 | 现有 Input placeholder 的风险；阶段 2 先去透明度，再验真实背景 |
| accent **60%** / surface | 2.59:1 | 3.42:1 | 现有 ring 并非两模式均 ≥3:1；焦点优先不透明角色，按控件内外实际邻色复测 |

普通文字/占位文字 ≥4.5:1；大字按 WCAG 大文本定义 ≥3:1；必要图标、可操作控件的识别边界/状态、焦点指示与相邻色 ≥3:1（纯装饰 hairline 不是识别手段）。默认 `:focus-visible` 为 **2px 环 + 2px 间隙**，受裁切时取内描边；高对比模式保留系统 outline。遇自定义皮肤不足，修角色配对或皮肤输入，不能改成固定白底黑字。

## 3. 三栏空间标尺

以 16px 根字号时的 CSS px 描述；字体/行高用 rem 或比例落实，服从应用字号与系统缩放。Apple / Linear 的桌面感来自固定对齐线、紧凑命中区和克制的层差。**三栏是职责，不是三个有阴影的 Card。**

| 部位 | 尺寸与布局 | 材质与行为 |
|---|---|---|
| 标题栏 | 现有 TopBar `h-11`（44），水平 12，动作间 6–8 | 侧栏底色 + 底边 hairline；保留 Electron drag/no-drag，点击区不落入窗口拖动区 |
| 左 · 导航 | SidebarFrame 默认 252；采用壳传入的宽度，不让 scene 自设一列。行高建议 28–32，组间 16，图文间 8 | `bg-sidebar`，右侧一条线；header/footer 固定、列表独立滚动；折叠保持可指向的 hidden aside，不留能 Tab 到的后代/游离菜单 |
| 中 · 主画布 | SplitPane 主槽 `flex-1 min-w-0 min-h-0`；目标阅读区至少 480，常规页边 24、紧凑 16。长回复建议上限 76ch；不要把整页套卡 | `bg-canvas`，助手正文用消息角色；画布无阴影。流式增长不带动侧栏/整窗滚动 |
| 右 · 检视 | 可选 SplitPane secondary 默认 420，实际以传入宽度为准；RightPreviewSlot 头高 40、边距 12；长路径截断，内容区自滚 | `bg-surface` + 左侧 hairline；只读文件/Diff，不在此塞设置或完整编辑器。关闭后焦点回打开预览的入口 |
| 临时层 · 锚定浮层/设置 | 菜单偏移 4，Popover 6。Kettu 设置现有宽 `min(1060px, 100vw − 64px)`、高 `100vh − 96px`，内侧导航 236（≤760 时 180），内容 padding 24 | `bg-surface-elevated` + hairline；模态用 `--flint-scrim`（canvas 72% 与透明混合，不是固定黑幕）。设置始终居中，关窗时保留草稿守卫 |

**窄窗策略（阶段 3）**：以容器可用宽度测算，三栏至少需「可见侧栏宽 + 主槽 480 + 实际右槽宽」（默认约 1152）。不够先收起常驻预览；用户主动查看时可借 Sheet 临时打开，再不够才收左栏；不清空资源/用户记忆宽度。返回宽窗恢复用户布局，不让隐藏层吃焦点。放大到 200% 仍能触达模态标题、内容与操作；长代码/表格仅在本区横滚。

| 标尺 | 取值及使用边界 |
|---|---|
| 字号 / 行高（px 等效） | 元信息 11/16（非关键标签）、紧凑标签 12/16、导航/控件 13/20 或既有 14/20、内容说明 14/22、回复正文 15/24、组标题 16/24、页标题 20/28、KPI 24/32。正文 400，控件 500，标题 600；不用颜色变浅或超细 CJK 代替层级。等宽代码走 `font-mono`，数值用 tabular-nums。 |
| 间距 / 控件 | 4 为主网格：4/8/12/16/24/32；2 用于内联微调，6 用于图标间隙。默认输入/按钮高 32，小 28，大 40；独立图标点击目标至少 24×24（通常 32×32），小 Switch/Checkbox 用关联 label 增大命中区，不拉大轨道/勾框。 |
| 圆角 | 4（Kbd/小标）、6（紧凑按钮/提示）、8（常规控件/行）、12（卡/菜单）、16（模态）；只有 Avatar、Switch、指示点等形义明确时用 full。 |
| 描边 / 阴影 | 平面和右槽不投影。分隔/浮层边框用 `border-[length:var(--flint-hairline)] border-border`：1 CSS px，现有 ≥2dppx 为 0.5px。建议统一菜单 `0 4px 16px`、模态 `0 16px 48px`；影色浅模式用 text 12%/18%、深模式用 sidebar 35%/50% 混透明，边框仍负责暗色轮廓。这是待抽的派生样式，不是现有 shadow token。收口现有 `shadow-xl/2xl` 与 ModalShell 的固定 rgba，不改冷启动投影。 |
| Lucide | 限制在 12（辅助箭头）/14（行内）/16（常规动作）/20（面板标题）/24（空态）。12–16 用 `strokeWidth={2}`；20–24 用 `strokeWidth={1.75}`，同组一致。具名导入、`currentColor`、`shrink-0`，不缩放 SVG 父层。装饰图 `aria-hidden`；图标按钮给按钮可访问名称，Tooltip 不能代替名称。 |
| 层叠 | 常驻栏 < 当前锚定浮层 < 模态遮罩 < 该模态及其子浮层。Portal 必须属于当前交互栈；相同 z-index 也要验证渲染/焦点顺序。Toast 可读但不夺模态焦点。禁止页面靠不断加大 z-index 解决嵌套。 |

### 回复正文：只有一条左基准线

设 `X` 为同一会话列第一段正文的起点。有无思考、折叠/展开、流式转完成，正文起点恒为 `X`。**思考是正文的兄弟块，不是包住正文的带缩进父级。** 容器共用 ≥28px 的左侧留白；思考标题起于 `X`，同一个 disclosure button 的 14px 图标外挂到标题左侧（相对标题定位，外探 24–28px），点击目标 ≥24px，可见焦点不被 overflow 裁掉。无思考时不造占位图标，有思考时不给 Markdown 加 `pl/ml` 或额外 grid 列。

~~~text
左侧留白    X：内容起点
       ▸   思考过程       ← 图标在留白，按钮可用 Space/Enter
           正文第一行…    ← 有思考
           正文第一行…    ← 无思考，仍是 X
~~~

按同一 viewport、字号、皮肤比首段边界：无思考 / 折叠 / 展开三者 `getBoundingClientRect().left` 之差 ≤1 CSS px（渲染取整容差）；设计值是 0。窄窗保留共用留白，不为单条回复让位；RTL 用 inline-start 镜像。

## 4. 标准乐高清册：28 个施工单元，29 个具名组件

需求标称「10 + 18」，逐名核对新增实际为 **19**。以下按 **10 个既有 + 18 个新增家族 = 28 个单元**；17a Collapsible 与 17b Accordion 同属 disclosure，**分开定义、实现、导出、测试**，并非别名。包含 Table 在内，19 个新增名称均是交付项。

**读表约定**：① 部件栏的 `X + Trigger/Content` 表示具名导出 `X`、`XTrigger`、`XContent`；已有的不同名称直接列明。② slot 栏 `menu: trigger/item` 表示 `data-slot="menu-trigger"`、`"menu-item"`；`自身` 表示不加后缀，如 `data-slot="button"`。slot 是 DOM 契约，不代表每个内部节点均需额外导出。③ `O` = `open?:boolean, defaultOpen?:boolean, onOpenChange?:(open:boolean)=>void`；`C` 同理为 `checked/defaultChecked/onCheckedChange`；`V<T>` 为 `value?:T, defaultValue?:T, onValueChange?:(v:T)=>void`。不同时传受控值和 default；`=` 后为默认，`?` 为可选。新 DOM 部件默认可接 `className`、ref 和适用的原生/ARIA 属性；有 children 的按部件组合。复杂键盘交互是验收行为，不是在页面重写 Base 状态机的指令。

### 01–10 · 在原契约上升级（不是替换组件）

| 单元 / 既有导出 | 必保的调用契约 | 目标 slot；质感升级 | 键盘 / 无障碍验收 |
|---|---|---|---|
| 01 **Button** · `ButtonProps, ButtonVariant, ButtonSize` | 原生 button 属性；`variant=secondary`：primary/secondary/ghost/danger；`size=md`：sm/md/lg/icon；`type=button` | `button: 自身`；保留 28/32/40/32 方形四档，以面/边区分次按钮，danger 有文义，不靠持续发光 | Tab 有清晰焦点，Enter/Space 只激活一次；原生 disabled 不触发；图标型有名字，不误提交表单 |
| 02 **Dialog** + Trigger/Close/Content/Title/Description · `DialogProps, DialogContentProps` | `O`、`canClose?:()=>boolean`、children；Content 的 `className` 落 Popup、`backdropClassName` 落遮罩；Trigger/Close 仍可 Base render | `dialog: trigger/close/backdrop/viewport/content/title/description`；居中抬升面，hairline + 单级阴影，不改 ModalShell 尺寸 | Title 命名，Description 按需关联；初焦点入内、Tab/Shift+Tab 限于顶层，Esc/允许的外点请求关闭，回触发点或合理后继。IME 组合事件或 canClose 否决时先 cancel、不回调关闭 |
| 03 **Input** · `InputProps` | 原生 input 属性、`invalid?:boolean=false`，保留 type/name/value/defaultValue/onChange、调用方 ARIA | `input: 自身`；32 高，默认 placeholder 用合格的 textMuted；invalid 有 danger 边 + 错误说明；聚焦微光只附着外壳 | 原生编辑、粘贴、Tab、IME；有 label 或 aria-label，错误文本用 aria-describedby 关联，保留 aria-invalid；placeholder 不作 label |
| 04 **Menu** + Trigger/Content/Item/Separator · `MenuContentProps` | Root/Trigger 保留 Base API；Content `sideOffset=4, align=start`（start/center/end）；Item/Separator 接 Base 部件 props | `menu: trigger/positioner/content/item/separator`；保留最小宽 168，图文行对齐；`data-highlighted` 与选中语义分开 | 触发按钮 Enter/Space/↓ 开，↑↓/首字母导航，Enter 执行，Esc 返回；禁用项不可执行；分隔符不可聚焦，Tab 不困在菜单 |
| 05 **Popover** + Trigger/Close/Content · `PopoverContentProps` | Base Root/Trigger/Close；Content `side=bottom, align=center, sideOffset=6`；side 支持四向、align 三档 | `popover: trigger/positioner/content/close`；保留 Portal + Positioner，贴锚、避碰、屏内限高，面色与 Menu 一致 | Enter/Space 开；按真实控件顺序 Tab，Esc/Close 关并返回锚点。保留 Root 的模态选择，不把非模态说明做成焦点陷阱 |
| 06 **ScrollArea** · `ScrollAreaProps` | children；`className` 在 Root、`viewportClassName` 在 Viewport；已有竖轨，不能把内容滚动转移到外层 | `scroll-area: 自身/viewport/scrollbar/thumb`；滚动/悬停/**键盘聚焦**可辨 thumb，容器不抢宽 | 需要键盘滚动的 viewport 可 Tab/可命名（若需补参，只新增可选 viewport props）；方向键/PageUp/PageDown 原生滚动，Tab 离开；不拦滚轮、不强制平滑 |
| 07 **Select** · `SelectProps, SelectOption` | `V<string>`；`options:readonly SelectOption[]`，项 `{value:string;label:string;disabled?:boolean}`；`placeholder='Select…'`、disabled/ariaLabel/className（在 Trigger）；仅 string 回调 | `select: trigger/value/icon/positioner/content/list/item/item-text/item-indicator`；按锚宽，显示 label 不显示内部 ID；勾标与键盘高亮分离 | 有名字的选择触发器，Enter/Space 或方向键开，↑↓/typeahead 找项，Enter 选、Esc 取消；禁用项不提交，选后读出值 |
| 08 **Switch** · `SwitchProps` | `C`、`disabled=false`、`ariaLabel?, className?`，回调布尔 | `switch: 自身/thumb`；保留 36×20 轨道，扩大外围命中区；开合靠 thumb 位置 + 颜色，窄端不贴边 | 有名 switch 暴露 checked；Tab 聚焦，Space 翻转，disabled 不变；不以颜色或滑动动画作为唯一状态 |
| 09 **Tabs** + List/Trigger/Panel | Root 保留 Base 的 value/defaultValue、onValueChange 与 orientation；Trigger/Panel 的 value 配对；List 透传 `activateOnFocus` | `tabs: 自身/list/trigger/panel`；可在 List 内加 `tabs-indicator` 装饰层，活动态文字不跟着 transform | tablist 有标签，按方向用 ←→/↑↓ 移焦；手动激活（Base 默认）用 Enter/Space，快速面板才选择自动激活；Tab 进入活动内容，不逐个停遍所有 tab |
| 10 **Tooltip**、`TooltipProvider`、`TooltipProps` | `content:ReactNode, children:ReactNode, side=top, sideOffset=6, className?`（Popup），Provider API 不变 | `tooltip: trigger/positioner/content`；紧凑圆角，文字短，无可点击内容；现有 span 包裹形态要验证真实焦点节点 | hover 与键盘 focus 均可触发、Esc 消失；描述挂到**真实触发控件**、不造第二个 tab stop、不抢焦点；对 disabled 控件另有可读说明。旧 children 写法仍工作 |

**兼容闸**：保留现有十个模块与 barrel 的所有 value/type 导入，含 `cn`、`TooltipProvider` 和 `DialogClose` 等不显眼的出口。以下部件名也应原样通过导入检查：`DialogTrigger/DialogClose/DialogContent/DialogTitle/DialogDescription`、`MenuTrigger/MenuContent/MenuItem/MenuSeparator`、`PopoverTrigger/PopoverClose/PopoverContent`、`TabsList/TabsTrigger/TabsPanel`。基线编译夹具覆盖直接路径与 `@/ui`，交互夹具覆盖 `default*` 初值、受控拒绝更新、回调次数/参数、ref/渲染宿主、部件级 className 和草稿/IME 关闭守卫。仅加样式、slot、可选参数；不能要求业务页先改完才能升级。

### 11–25 · 新增基础件与交互件（拟建 API）

以下是 **Flint 包装层**的签名，不是让调用方猜上游 props。`Tone` = neutral/accent/success/warning/danger/info；`orientation` = horizontal/vertical。原生语义够用就不引 headless 状态机；需浮层、复合焦点、表单状态时包 Base 对应部件，不自己处理文档级事件。

| 单元 / 具名导出 → 底座 | 核心 props / 值域 | 目标 slot / 材质 | 键盘 / 读屏契约 |
|---|---|---|---|
| 11 **Badge** → span | `tone?:Tone=neutral, size?:sm/md=sm, icon?:ReactNode`，children 为标签文字 | `badge: 自身/icon/label`；微 tint + 同色系实字，状态用短词如「离线」，不做小号按钮 | 静态，不可 Tab、无 button/status 默认角色，图标装饰；动态播报只由拥有状态的父层负责一次 |
| 12 **Card** + Header/Title/Description/Content/Footer → 结构 HTML | `variant?:flat/outlined=flat`；Title `level?:2/3/4=3`；Header/Content/Footer 容纳子节点 | `card: 自身/header/title/description/content/footer`；平面用 surface，outlined 加 hairline；12 圆角，内容区 16 内距 | 容器不进 Tab、不默认可点击；标题用真实 h2/h3/h4；有操作放命名链接/按钮，不给整卡 div 模拟链接 |
| 13 **Separator** → hr / 装饰线 | `orientation?=horizontal, decorative?:boolean=true` | `separator: 自身`；水平用 hairline 高，垂直等价宽，背景 border | 装饰时 aria-hidden；有语义用原生 hr 或 role=separator，垂直线标 aria-orientation；不进 Tab，不冒充可拖分隔器 |
| 14 **Avatar** + Image/Fallback → Base Avatar | `size?:sm/md/lg=md`（20/28/36）、`label?:string`；Image `src:string`；Fallback children 为首字/图标，`delayMs?:number=0` | `avatar: 自身/image/fallback`；固定方框防载入抖动，失败显示 fallback | 外层有 label 时为具名 img，内部 img 空 alt、首字不重复朗读；旁有同名文本可省 label 作装饰。无 Tab，不把 Avatar 当账户按钮 |
| 15 **Sheet** + Trigger/Content/Title/Description/Close → Base Dialog 侧置配方 | `O, canClose?:()=>boolean`；Content `side?:start/end=end`（逻辑方向），`className?, backdropClassName?` | `sheet: trigger/backdrop/viewport/content/title/description/close`；仅窄窗临时检查器，宽建议 min(420px, 100%)；复用 Dialog 行为，不嵌两层模态 | 命名 dialog、开时入内、Tab 圈闭、Esc/Close 回入口；保留 IME/关闭守卫。常驻右槽不是 modal，也不 trap |
| 16 **AlertDialog** + Trigger/Content/Title/Description/Cancel/Action → Base AlertDialog | `O, busy?:boolean=false`；Action `onConfirm:()=>void 或 Promise<void>`。pending 时禁止二次提交；成功才请求关闭，失败保留内容与错误 | `alert-dialog: trigger/backdrop/content/title/description/cancel/action`；危险操作有明确动词，不用通用「好」 | role=alertdialog，关联标题与后果说明；初焦点给取消等低风险动作，Tab 圈闭；外点不关；Esc=取消而非确认，busy/IME 不误关，结束回原位 |
| 17a **Collapsible** + Trigger/Panel → Base Collapsible | `O, disabled?:boolean=false`；Panel `keepMounted?:boolean=false` | `collapsible: 自身/trigger/panel`；单段显隐，带方向标，动效见第 5 节 | 一个有名按钮，Enter/Space 切换，aria-expanded 并关联面板；关闭内容不可 Tab；外部收起时若焦点在内，先回 Trigger |
| 17b **Accordion** + Item/Header/Trigger/Panel → Base Accordion | `V<string[]>`，默认空，`multiple?:boolean=false`（单开仍是至多一项的数组）；Item `value:string, disabled?:boolean`；Panel `keepMounted?:boolean=false` | `accordion: 自身/item/header/trigger/panel`；多段分组，用分隔线而不是卡中卡；与 17a 共用面板动效，不共享状态 | 正确层级的 heading 内只有 toggle button；Tab 可逐标题到达，Enter/Space 展收；纵向 ↑↓、Home/End 在标题间移焦，不因移焦而展开；隐藏区不可 Tab |
| 18 **ContextMenu** + Trigger/Content/Item/Separator → Base ContextMenu | `O, disabled?:boolean=false`；Trigger 用 Base render 绑定现有可聚焦目标；Item `disabled?, onClick?`（Base item 事件） | `context-menu: trigger/positioner/content/item/separator`；对齐点按坐标，键盘开时锚到目标边界；与 Menu 同一行距 | 右键不是唯一入口：Shift+F10 / Menu 键从聚焦目标打开；另保留可见「更多」Menu 到同一组动作，系统截走菜单键也能到达；↑↓/首字母、Enter、Esc 回原目标。编辑框保留原生文本菜单 |
| 19 **HoverCard** + Trigger/Content → Base **PreviewCard** | `O`；Trigger 保留 link 的 `href`，`delay?:number=600, closeDelay?:number=300`（ms）；Content `side?=bottom, sideOffset?=6, align?=start` | `hover-card: trigger/positioner/content`；仅二级预览，悬停移入卡片不立即消失。不把 Tooltip 拉宽当卡片 | 真链接可 Tab/Enter，聚焦可见预览、Esc 可收，不抢焦点/不 trap；关键说明在链接名或可抵达的目标页，卡片不承载只能悬停才能执行的操作 |
| 20 **ToggleGroup** + Item → Base ToggleGroup + Toggle | `V<string[]>` 默认空；`multiple?:boolean=false, orientation?=horizontal, disabled?`；Item `value:string, disabled?` | `toggle-group: 自身/item`；单选至多一项，多选保留集合；按下的项有轮廓/形状，不只着色 | 具名 group，按钮 aria-pressed；Tab 入组、沿方向键移焦、Space/Enter 切换，Tab 出组；不是用来切 tabpanel 的伪 Tabs |
| 21 **Kbd** → kbd | children 为显示键/组合键，`title?:string`；平台差异由调用方传展示文案 | `kbd: 自身`；font-mono、细边、4px 圆角，组合键间 2–4 | 只说明、不绑定快捷键、不进 Tab；实际动作的按钮/菜单项可附 aria-keyshortcuts；符号组合要有可读全称 |
| 22 **Textarea** → textarea | 原生多行属性，`invalid?:boolean=false, rows?:number=3, resize?:vertical/none=vertical`；原生 value/defaultValue/onChange | `textarea: 自身`；与 Input 同边界、错误态和 padding，行高 22 起 | label 关联，错误描述可读；Enter 换行、Tab 离开，不劫持输入法。若场景另设提交键，组合输入期间不可提交 |
| 23 **Checkbox** + Indicator → Base Checkbox | `C, indeterminate?:boolean=false, disabled?, required?, name?, value?:string`；checked 回调为 boolean，mixed 单独表达；遵循 Base 表单接线 | `checkbox: 自身/indicator`；勾与短横分别表示 on/mixed，配可点击 label 与外圈焦点 | Tab、Space 切换；可访问名称与 checked/mixed 可读，禁用不提交变更；有 name 时验真实表单提交，不重复造 hidden input |
| 24 **Progress** + Label/Track/Indicator → Base Progress | `value:number 或 null` 必传，`max?:number=100` 且 >0，最小 0；真实单位可用 aria-valuetext | `progress: 自身/label/track/indicator`；已知值夹在区间内，null 显示静态不定态而非虚构百分数 | 具名 progressbar；确定态有 aria-valuemin/max/now，不定态省略 now；不进 Tab、不逐帧播报，完成用独立简短状态 |
| 25 **Slider** → Base Slider（首版单拇指） | `V<number>` 默认 min；`min=0, max=100, step=1, largeStep=10, orientation?=horizontal, disabled?`；`onValueCommitted?:(v:number)=>void`；`ariaLabel?:string` 或 `aria-labelledby` 命名 Thumb，可选 `aria-valuetext` 说明单位 | `slider: 自身/control/track/indicator/thumb`；拖动与键盘共用刻度；实时预览走 change，昂贵写入走 committed | Tab 入具名 slider，方向键 ±step（随方向/RTL），PageUp/Down 大步，Home/End 到边界；读出值与单位，disabled 不改值 |

### 26–28 · 工作台组合件（拟建 API）

| 单元 / 导出与公共输入 | 部件 / slot | 操作与边界 |
|---|---|---|
| 26 **Command** + Input/List/Item/Empty → Base Autocomplete 内联列表。`items:readonly CommandEntry[], query?:string, defaultQuery?:string='', onQueryChange?:(s:string)=>void, onExecute:(id:string)=>void`；`CommandEntry={id:string;label:string;keywords?:readonly string[];disabled?:boolean}`。List 以 `children:(entry)=>ReactNode` 渲染过滤后的项，Item 接 `entry` | `command: 自身/input/list/item/empty`（自身是有实际布局的面板，不向 headless Root 塞属性）。用 label + keywords 过滤，id 稳定，零结果渲染 Empty；模态形态放入**现有**具名 Dialog，输入与列表同层，不再套一个可关的弹窗 | combobox 有名且 aria-controls 指向 listbox，输入保持焦点，活动 option 经 aria-activedescendant 可读。↑↓ 导航、Enter/点击同一路径执行一次；空结果/禁用/IME 不执行，Tab 正常，Esc 仅退最上层、还焦。Ctrl/Cmd+K 仍归 shell/shortcuts，不另装 cmdk、不在每个面板注册全局监听 |
| 27 **Toast**、`ToastProvider`、`ToastViewport` → Base Toast。Provider 接 `notices:readonly ToastNotice[], onDismiss:(id:string)=>void, limit?:number=3, timeoutMs?:number=5000`；`ToastNotice={id:string;title:string;description?:string;tone?:Tone;timeoutMs?:number;action?:{label:string;onClick:()=>void}}`。Viewport 接 `label:string`，按 id 展示 `Toast notice={…}` | `toast: viewport/自身/title/description/action/close`；壳只挂一个 Provider/Viewport。以现有通知 id 做适配/去重，Base 管可视生命周期、关闭回写同一 id 一次；沿用上游已拥有的超时则关闭组件计时，不并跑两套队列/时钟 | 新 toast 不夺焦点；普通通知 polite，真正紧急的才 assertive，只有一处播报。F6 到通知区/返回，动作与关闭可 Tab、Enter/Space；悬停/焦点暂停计时，重要或带动作默认常驻（timeoutMs=0）；显式 notice.timeoutMs 优先于 Provider 默认。不用整条 toast 当关闭按钮，错误补救也不只存在瞬逝提示中 |
| 28 **Table** + Caption/Header/Body/Footer/Row/Head/Cell → 原生表格。`density?:compact/comfortable=compact, stickyHeader?:boolean=false, className?`（table）、`viewportClassName?`（横滚容器）；Head `scope?:col/row=col, sort?:ascending/descending`，Cell 接原生 td 属性 | `table: viewport/自身/caption/header/body/footer/row/head/cell`；对应 table/caption/thead/tbody/tfoot/tr/th/td；行高目标 32/40。表头吸顶用不透明 surface，数字右齐 tabular-nums；横滚限于表格框 | caption 或 aria-labelledby 命名，行/列头正确关联。排序用 th 内有名 Button，仅当前排序头设 aria-sort；Tab 只停真实动作（需键盘横滚时另给视口可达入口）。只读表不是 ARIA grid，不造逐格 Tab 或方向键陷阱 |

**组合边界例**：会话状态 = Badge + 可见状态词；「更多」= Menu，右键复用同一动作模型；筛选 = Input，选择固定值 = Select，输入执行动作 = Command；破坏性确认 = AlertDialog，而非 Toast；展开一段思考 = Collapsible，多段设置 = Accordion；永久右槽 = SplitPane，窄窗临时检查器才是 Sheet。

## 5. Arc 弹性动效：动作跟手，内容稳住

从本节起，**[Arc 动效规格](polish/ARC_MOTION_SPEC.md) 是 A–E 车道唯一的动效标准源**。第 1 节记录的是阶段 1 的现场；本轮仅对交互弹簧、布局投影新增 `motion` 运行时，不给每个场景引一套库。控件仍由原生元素 / Base UI 管焦点、IME、选中和开合；弹性不代替反馈。

| 什么时候用 | 本包入口与边界 |
|---|---|
| 手指按下、指针掠过、快速改选 | `snappy` 给小控件；`bouncy` 给命令栏这类短促的主反馈。同一目标改向时延续当前位置**和速度**，不靠换 key 或重播进场制造弹性。 |
| 阅读、重排、空间关系 | `gentle` 给正文等低刺激入场；`layout` 给 FLIP、活动指示片、卡片到详情。只投影装饰面或位置，长文本不随父层拉伸。先提交最终布局再投影，不逐帧改宽高。 |
| 运行时 / 轻量退路 | 从 `@/ui/motion` 取部件。在参与交互的子树装一次 `MotionProvider`：普通进出/按压用默认 `animation`，布局/共享元素/拖拽才选 `max`；按需加载功能，不在启动入口全量引入。一次性 CSS 入场用同名 `--flint-spring-*` 曲线与时长；CSS 不承诺保留速度。 |
| 既有七种配方 | 保留 TextShimmer、BorderBeam、NumberTicker、SlidingPill、AnimatedCollapsible、CardHighlight（SurfaceGlowCard）和 EnterTransition 的导出、语义与静态状态。不要叠加两套入场/指示片；流式文本不逐 token 动，空闲没有帧循环。 |
| 减动效 / 无动画 | 系统 reduce **或** `html[data-flint-reduced-motion="reduce"]` 命中即到终态；运行中切换也生效。隐藏/卸载清理，恢复不补播。可操作状态、读屏通知和还焦不等动画完成。 |

只插值 **transform / opacity / 局部 filter**；正常静止起步的位移过冲 ≤6%，进场有弹、退出更短。禁止全窗 blur、常驻 will-change、整列文字缩放、按列表长度无限延迟、轮询。色彩与玻璃只用于区分层次，仍用第 2 节的皮肤角色；焦点环、轮廓和可读对比度优先。

**验收入口**：[交互矩阵及 A–E 待办](polish/INTERACTION_MATRIX.md) · [按场景对标及阈值](polish/BENCHMARKS.md) · [本机基线画廊](polish/baseline/index.html)。第 0 棒只交底座与证据，不代表业务页面已经迁入新配方。

## 6. 阶段 2 / 3 施工顺序与放行条件

| 先后 | 交付切片 | 放行条件（未实现不算通过） |
|---|---|---|
| 2A · 冻结与校准 | 以第 4 节既有十件建导入/行为夹具；先补 slot、失焦/禁用/错误态、文字与焦点对比，再统一描边/阴影。独立保持旧导出可用 | 直接模块、primitives barrel、`@/ui` 的旧用法无需改源码即可类型检查。渲染单一宿主、ref 落点正确；保留 `SelectOption` label/value 区别、Dialog 的 IME/canClose、Tooltip 的真实焦点描述等回归 |
| 2B · 补件 | 先 11–14、21–25、28（显示/表单）；再 15–20（含 17a/b）、26–27（浮层/组合）。写完一件同时补具名导出、可访问样例和状态测试；不要发布空壳占名 | 每件至少覆盖适用的默认/受控、disabled/invalid/empty、键盘/指针、ARIA 名称与回调；受控拒绝更新不视觉偷跑。ContextMenu 有键盘等价入口，Command 在中文候选中 Enter 不执行，Toast 不双报 |
| 2C · Arc 动效底座 | 静态终态 → 局部弹簧 → 需要空间连续性时再启用布局投影。保持既有七种配方兼容 | 定向 Vitest 验中途改向、reduce 双入口、停机和卸载。按真实交互窗口录屏：rAF 间隔 >20ms 的比例 <2%、CLS <0.02、INP <100ms，记录 Long Task；无有效样本不算通过。人工复核焦点、过冲与交互结束后 10 秒无空闲帧循环/轮询 |
| 3 · 渐进接入 | 经各车道同意逐个替换：侧栏筛选/状态/归档 → Input/Badge/Collapsible；全局搜索内容 → Command；通知 → 单 ToastViewport；首页 KPI → Card/NumberTicker；回复思考标题 → disclosure 配方。组件未导出前不写假 import | 比较同一任务迁移前后：焦点落点、快捷键、窗口拖拽、草稿守卫、滚动位置和右侧资源不变；保留单入口与原状态源，可逐件回退。此路线不授权阶段 1 动任何实现文件 |

**交付检查矩阵**（后续阶段执行；本阶段只审查与写文档）：

1. **皮肤**：Paper light/dark、Obsidian dark/light，以及 Prism light/dark 六格，用同一组件样张（Input、主/危险按钮、选中行、浮层、代码/消息）。核计算后的前景/实底，包括 alpha、Portal、选中与禁用邻态；Color.js 成功解析不等于对比度达标。Prism 实物若不可用，先用带双 variants 的测试输入验证缺色回退/切换，并将 Prism 真皮肤验收明确标为待测，不冒称通过。
2. **焦点**：从按钮开 Dialog → 子 Menu/Popover → Esc；一次只退一层，Tab/Shift+Tab 不漏到底层；若原触发点已删除，回有意义的相邻项。未保存草稿、IME、异步失败、外点各验一次；静态 Badge/Kbd/TableCell 不多生 tab stop。用读屏核名称/角色/状态与即时通知次数。
3. **版式**：宽窗/窄窗、100%/125%/150% 及 200% 缩放，长中英文标题、RTL/键盘路径各走一遍。查字体不糊、对齐 X 不漂、hairline 不变双线、只有预期 pane 滚动、可点击目标不被标题栏拖动层或视觉装饰遮住。
4. **自动与人工分工**：类型检查 + Vitest 适合导入、受控回调、DOM slot/ARIA、减动效取消、卸载清理；真实 Electron/Chromium 才签核焦点圈闭、原生菜单键、IME、像素/对比度、缩放与空闲性能。没有运行的检查注明待测，不拿 DOM 快照代替。

### 上游依据（取舍可回查）

- [shadcn/ui · Open Code / Composition](https://ui.shadcn.com/docs) 与 [Base 版 Button](https://ui.shadcn.com/docs/components/base/button)：借可读源码、具名部件、variant 契约，不照搬默认 variant 或 CLI 产物。
- [Base UI · Composition](https://base-ui.com/react/handbook/composition)、[Tabs](https://base-ui.com/react/components/tabs)、[Collapsible](https://base-ui.com/react/components/collapsible)、[Accordion](https://base-ui.com/react/components/accordion)：复用 render 合并、键盘状态机和测量变量，不伪造另一库的部件/属性。
- [Preview Card](https://base-ui.com/react/components/preview-card)、[Autocomplete](https://base-ui.com/react/components/autocomplete)、[Toast](https://base-ui.com/react/components/toast)：分别支持非打断预览、可输入列表与通知区键盘导航。表中 Flint 包装参数是本地契约；施工以本包 1.9 系列可用 API 为准。
- [Tailwind · Theme variables](https://tailwindcss.com/docs/theme)、[Lucide · Stroke width](https://lucide.dev/guide/basics/stroke-width)：将 utility 连到运行时角色，以同一套描边图标统一密度。
- [Magic UI · Animated Shiny Text](https://magicui.design/docs/components/animated-shiny-text)、[Border Beam](https://magicui.design/docs/components/border-beam)、[Number Ticker](https://magicui.design/docs/components/number-ticker) 与 [Aceternity · Hover Border Gradient](https://ui.aceternity.com/components/hover-border-gradient)：只取「正在工作」「已获焦」「值变化」「可操作」四个信号，弃演示页的面积、循环和依赖。
- [WAI-ARIA APG · Patterns](https://www.w3.org/WAI/ARIA/apg/patterns/)、WCAG 2.2 [文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) / [非文字对比度](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html)：行为与验收优先于截图相似度。
