# Arc 第 0 棒 · 交互状态矩阵

接棒时先按部件查八态，再按场景走一遍真实任务。**清册来自源码，表中行为是验收目标，不是测试结果。** 录屏只覆盖[基线画廊](baseline/index.html)中的任务，不能代替这份矩阵的手工验收；原生桌面、读屏器和真实输入法仍须另测。以下路径均相对 `src/web-ui-next`。

依据：[设计系统第 4 节](../DESIGN_SYSTEM.md#4-标准乐高清册28-个施工单元29-个具名组件)、[实际导出](../../src/ui/primitives/index.ts)、[场景首层](../../src/scenes)与[壳层首层](../../src/shell)。按设计系统的 28 个施工单元计数：Collapsible 与 Accordion 同属展开家族但分列，得到 **29 个具名主件**；再单列入口实际导出的 **NativeSelect**。子部件在所属行，不把类型、工具函数 `cn`、内部 slot 或无 DOM 的 Provider 多算成主件。

## 怎么用八态

| 列 | 手上怎么做 | 应观察什么 |
|---|---|---|
| H · 悬停 | 指针移入、移出，再换触屏或仅键盘 | 只提示可交互对象；离开恢复。不把唯一操作、说明或补救藏在悬停里。 |
| P · 按下 | 按住、移出取消、释放；再用该角色的激活键 | 瞬时反馈与选中、展开、执行中分开；取消不误触，完成只调用一次，不挪动正文。 |
| F · 焦点 | 从前一项 Tab 进入，Shift+Tab 返回，再用复合控件约定键 | 名称、角色、值与可见焦点一致；环不裁切。只有真实操作或必要的滚动入口进 Tab 顺序。 |
| D · 禁用 | 禁用一项，再试鼠标、键盘、快捷键 | 都不能执行或写值；不只降透明度。原生 disabled 与可聚焦但不可执行的 aria-disabled 按各自语义处理；只读不等于禁用。 |
| L · 加载 | 让请求延迟，连续操作两次，再完成或取消 | 调用方区分“仍在取数”与“已无数据”；保留上下文，阻止重复提交，给可读的忙碌状态，不伪造进度。 |
| E · 空内容 | 首次无数据、清空输入、筛到零项分别试 | 区分未填、零条、无匹配；给出对应下一步。不可用空白或永转代替结果。 |
| err · 错误 | 制造输入错误、读写失败或断连，再重试 | 用文字说明原因与可行补救；保留草稿/上次值；不只变红，不只发一条消失的通知。 |
| 长文 · 长内容 | 混排中文、无空格长串、长路径和多行；缩窄、放大再操作 | 正文能读全；定位信息必要时可复制/查看全称。按钮、焦点、关闭/重试不被挤走；横滚限于需要的视口。 |

**读格规则：**“宿主：…”表示该态属于组合它的页面、表单或数据源，不暗示原语有对应 prop；“NA·静”＝纯展示、无独立交互，“NA·无”＝该部件没有该种值、数据或生命周期，“NA·系统”＝操作系统接管、不可要求自绘同款效果。NA 只免该格的部件级操作，不免容器或子控件自己的验收。Root、Provider 若无实体节点，检验状态传递即可，不造焦点站。表中引用其他行时继承被引用列的规则。

**附属部件怎么落格：**
- 按钮型 Trigger、Close、Cancel、Action 继承 Button 的 H/P/F/D，再叠加本行的开关、还焦或确认规则。HoverCardTrigger 是链接，ContextMenuTrigger 保留原目标语义；TabsTrigger、Item、Thumb、Input 按各自角色验键，不套通用按钮按键。由一个真实宿主承接 ref、事件和可访问名，不嵌套两层按钮。
- Content、Panel、List、Viewport 承接本行的 L/E/err/长文；容器本身的 H/P/D 通常是 NA·静。F 查子项进出、限焦或键盘滚动，不给每个容器都加 Tab 停靠点。关闭时即使还在退场，隐藏子项也不能操作。
- Title、Description、Label、Header、Footer、Caption、Separator、Indicator 等非操作部件，H/P/D 是 NA·静；F 查语义关联或装饰是否被略过，不设独立焦点。L/E/err 随家族显示对应文本或标记，无数据职责则 NA·无；长文跟随父行换行或限宽。AvatarImage/Fallback 接管图像状态；TableHead 里的排序按钮、Toast 内动作等按真实控件单测。

## 主件与附属部件

附属导出写全名；未单独导出的轨道、指示器、弹出列表等按实际 DOM 角色检查。每行均按 **H → P → F → D → L → E → err → 长文** 读取。

| 主件 / 附属部件 | H | P | F | D | L | E | err | 长文 |
|---|---|---|---|---|---|---|---|---|
| **Button** | 按钮面提示可点 | Enter/Space、点击各一次 | 图标按钮有动作名和环 | 原生禁用不提交 | 宿主：防连按，保留动作名 | 仅图标也须有名，不留空按钮 | 宿主：就地解释失败、允许重试 | 不挤掉图标或裁焦点 |
| **Dialog** · DialogTrigger、DialogClose、DialogContent、DialogTitle、DialogDescription | 仅触发/关闭按钮反馈 | 请求关闭经 canClose 守卫，不穿透 | 名称取标题；初焦入内、双向限焦、退出还焦 | 禁用入口不打开；拒绝关闭保持焦点 | 宿主：内容忙，不丢退出途径 | 无说明可省略关联，标题不可空 | 宿主：表单失败留在层内、保留值 | 内容区滚动，标题/关闭仍可达 |
| **Input** | 可编辑边界 | 点击定位，不代替提交 | 可见 label 或可访问名；可选文本 | disabled 不编辑；readonly 仍可读/复制 | 宿主：校验中保值 | 占位符非标签；必填按提交策略提示 | aria-invalid + 关联错误文本 | 单行内滚至光标，不撑宽表单 |
| **Menu** · MenuTrigger、MenuContent、MenuItem、MenuSeparator | 行高亮≠选中 | 触发开，点击/Enter 执行一项 | ↓/↑、首字母导航，Esc 还焦；分隔不聚焦 | 禁用项不执行 | 宿主：旧命令不可误执行 | 宿主：无命令给原因或不提供入口 | 宿主：命令失败可找回/重试 | 贴锚避碰，长菜单可滚 |
| **Popover** · PopoverTrigger、PopoverClose、PopoverContent | 锚点和关闭件反馈 | 点击/键开关 | 按实际模态策略 Tab；Esc/Close 后回锚点 | 禁用触发不打开 | 宿主：贴锚内容忙碌 | 宿主：无详情给说明 | 宿主：层内补救 | 屏内换行/限高，不遮唯一关闭件 |
| **ScrollArea**（视口、滚动条、滑块） | 溢出时提示滚动条 | 拖块/滚轮不触发内容动作 | 需键盘滚动时视口具名可达；方向/Page 键，Tab 可离开 | NA·无：不禁整块阅读 | 宿主：补页保阅读锚点 | 无溢出不造可拖假象 | 宿主：分页失败原位重试 | 末行及其焦点环可滚入视野 |
| **Select**（触发器、值、选项、勾标） | 活动项与已选勾标分离 | 打开、选值各一次 | 有名；方向键/首字母定位、Enter 选、Esc 取消 | 禁整个控件/单项都不提交 | 宿主：待取选项不当零项 | 未选显示占位；无项说明来源 | 宿主：取项失败/失效值可辨 | 触发器显示标签而非 ID，列表可读全 |
| **Switch**（轨、拇指） | 轨道提示可切换 | 点击或 Space 翻转一次 | 读名称、开关角色与 checked | 禁用不改值 | 宿主：保存中防竞态 | NA·无：关不是空 | 宿主：拒绝写入恢复实际值并说明 | 长标签换行，不压扁拇指 |
| **Tabs** · TabsList、TabsTrigger、TabsPanel | 悬停与当前页分开 | 点选；手动模式 Enter/Space 激活 | 有名 tablist，方向键按轴；tab 和面板关联 | 禁用页签不激活 | 宿主：换页加载标在面板 | 空页给下一步，不误示未选 | 宿主：当前面板局部重试 | 页签溢出仍能定位活动项 |
| **Tooltip** · TooltipProvider | 悬停出现，移出可收回 | NA·静：提示本身无操作 | 触发器聚焦也有说明；Esc 收，不抢焦点 | 禁用原因另有可读文本 | NA·无 | 无说明不弹空泡 | NA·无：不是报错唯一通道 | 限宽换行；长篇/链接改用显式入口 |
| **Badge** | NA·静 | NA·静 | 不独立进 Tab；状态词可读 | NA·静 | 宿主：用词区分“同步中” | 无状态不留空胶囊 | 文字/图标与颜色并用 | 关键状态词不截成同一前缀 |
| **Card** · CardHeader、CardTitle、CardDescription、CardContent、CardFooter | 静态面不假装可点 | 仅内层真实按钮/链接执行 | 标题有层级；Tab 只到真实控件 | 禁内层动作不禁阅读 | 宿主：局部占位，保留标题 | 宿主：内容区给下一步 | 宿主：内容区原因+重试 | 标题/正文换行，页脚可达 |
| **Separator** | NA·静 | NA·静 | 不聚焦；按信息结构区分装饰与有语义分隔 | NA·静 | NA·无 | NA·无 | NA·无 | 随容器，不能撑出额外滚动 |
| **Avatar** · AvatarImage、AvatarFallback | NA·静 | NA·静 | 本体不聚焦；替代名与旁边姓名不重复读 | NA·静 | 加载时占位同尺寸 | 缺图给缩写/图形与姓名 | 图加载失败显示 fallback，不循环闪图 | 长名留给相邻文本，缩写不撑框 |
| **Sheet** · SheetTrigger、SheetContent、SheetTitle、SheetDescription、SheetClose | 入口/关闭件同 Button | 开关不穿透背景 | 模态内限焦、Esc 只退本层、关后还焦 | 禁用入口不弹层 | 宿主：层内忙，可退出 | 无条目给说明，保留标题 | 宿主：保留内容和补救 | 窄窗长面板独立滚动 |
| **AlertDialog** · AlertDialogTrigger、AlertDialogContent、AlertDialogTitle、AlertDialogDescription、AlertDialogCancel、AlertDialogAction | 取消与危险动作可区分 | 仅确认才执行；外点不关，Esc 取消 | 初焦安全项、说明后果、限焦还焦 | 不可确认时仍可读原因 | busy/异步确认期间不二次执行、不误关 | 无对象不展示可执行的危险动作 | 失败留在层内；宿主给原因与重试 | 完整读到对象与后果，再到双按钮 |
| **Collapsible** · CollapsibleTrigger、CollapsiblePanel | 仅触发面 | Enter/Space 切一次 | 报 expanded 并关联面板；外部收起时若焦点在内则回触发器 | 禁用不切换 | 宿主：面板内加载 | 无详情说明或移除入口 | 宿主：展开后局部重试 | 展开/收起不改兄弟正文左基线 |
| **Accordion** · AccordionItem、AccordionHeader、AccordionTrigger、AccordionPanel | 仅标题触发面 | 切换对应项，不误动其他项 | Header 内具名按钮；↑↓/Home/End 移焦不展开，Tab 到可见内容 | 禁用组/项不切换 | 宿主：各项独立 | 空面板给说明；空组不留无名入口 | 宿主：单项失败不清除其他项 | 多行标题保留箭头，末项可达 |
| **ContextMenu** · ContextMenuTrigger、ContextMenuContent、ContextMenuItem、ContextMenuSeparator | 项高亮，不把悬停当执行 | 右击打开；编辑框保留原生文本菜单 | Shift+F10/菜单键开；另留“更多”入口；导航/返回同 Menu | 对应动作与普通菜单同禁用 | 宿主：目标状态刷新不误用旧项 | 无可用动作说明原因 | 宿主：错误回到原对象处理 | 屏边避碰，长目标名不截掉动词 |
| **HoverCard** · HoverCardTrigger、HoverCardContent | 可从锚点移入预览阅读 | Enter/点击保留链接导航，不被预览截走 | 聚焦有等价信息；Esc 可收，不劫持 Tab | NA·无：链接无原生 disabled；宿主显式解释不可用原因 | 宿主：异步预览不跳位 | 无预览给可见替代信息 | 宿主：失败不阻断主任务 | 限宽换行；需深度操作改显式详情 |
| **ToggleGroup** · ToggleGroupItem | 区分经过与已按下 | Space/Enter 或点击，按单/多选语义更新 | 组及项有名、方向移焦、读出 pressed | 禁用组/项不写值 | 宿主：更新中保留当前选项 | 允许无值时与禁用分开 | 宿主：写入失败恢复已知选择 | 长选项仍可读、可定位 |
| **Kbd** | NA·静 | NA·静：键帽不监听快捷键 | 不聚焦，组合键能按平台读懂 | NA·静 | NA·无 | 无快捷键则省略 | NA·无 | 组合不拆成歧义；不遮动作名 |
| **Textarea** | 同 Input | 点击定位、拖选 | 标签与输入关联；Enter 换行，业务提交键另验 | 同 Input | 宿主：发送中不吞草稿 | 空草稿不误提交 | 关联错误且可继续编辑 | 多行粘贴、滚动、末尾光标与动作区同时可用 |
| **Checkbox** · CheckboxIndicator | 标签与框是同一命中意图 | 点击标签/Space 各切一次 | 报名称与勾选/混合态；Indicator 不单独聚焦 | 不改变值 | 宿主：批量写入不重复 | 未勾≠空；部分选中读 mixed | 宿主：必选/保存错误与控件关联 | 标签换行，勾标与首行对齐 |
| **Progress** · ProgressLabel、ProgressTrack、ProgressIndicator | NA·静 | NA·静 | 有名 progressbar，不进 Tab | NA·静 | 已知值给范围/当前值，未知省略 now；不逐帧播报 | 无任务不显示，0 是有效值 | 宿主：失败显原因，不画满格假完成 | 标签、单位和值均可读 |
| **Slider**（控制区、轨道、填充、拇指） | 可调部位突出 | 拖动预览，释放只提交终值一次 | 拇指有名和值/单位；方向、Page、Home/End | 禁用不滑动不提交 | 宿主：昂贵保存走提交，不逐帧写入 | NA·无：最小值不是空 | 宿主：越界/保存失败说明真实值 | 长单位可读，不压缩到无法调节 |
| **Command** · CommandInput、CommandList、CommandItem、CommandEmpty | 活动项可辨 | 点击/Enter 同一路径执行一次 | 输入持焦，↑↓ 改活动项，关联列表；Esc 顶层还焦 | 禁用结果不可执行 | 宿主：等待中不执行旧结果 | 无匹配显示 Empty，可改词 | 宿主：搜索失败≠零匹配，保查询重试 | 长命令名/路径仍能区分同名前缀 |
| **Toast** · ToastProvider、ToastViewport | 指向通知暂停超时 | 动作/关闭只回写同一 ID 一次 | 新通知不抢焦；F6 到达/返回；焦点暂停计时 | 禁用的是具体动作，不禁阅读 | 宿主：同一操作不叠多条通知 | 队列空不留遮挡或死焦点 | 普通通知 polite，紧急才 assertive；原任务也可补救 | 重要/带操作通知有时间读完，动作可达 |
| **Table** · TableCaption、TableHeader、TableBody、TableFooter、TableRow、TableHead、TableCell | 行提示不暗示整行可点 | 排序用表头内按钮，不做单元格伪按钮 | 表名、行列头关联；Tab 只到动作/必要横滚口，读 aria-sort | 禁真实动作，不禁读表 | 宿主：保表头、说明正在取数 | Body 给零行/零匹配说明，列数匹配 | 宿主：区分失败和空表并可重试 | 横滚只在表框；长表头不盖住焦点 |
| **NativeSelect**（补列：原生 select/option） | 闭合控件可辨；弹出项 NA·系统 | 原生唤起/选值；有 name 时查表单提交值 | 关联 label，分组用 optgroup；键盘选值依平台 | 查 fieldset/select/option 禁用，不能选禁用项 | 宿主：取项中不提交占位值 | 未选与没有选项分别说明 | 宿主：失效选项、保存失败关联说明 | 窄窗保控件与值名，系统弹层不按像素验收 |

### 所有家族共用的无障碍与 IME 复测

- **语义先于颜色与动效。** 读出名称、角色、当前值/展开态、必要说明；表单错误用 `aria-invalid` 与描述关联。图标按钮有名称、命中区至少 24×24；Tooltip 不作唯一 label。普通文本/占位对实际合成背景目标 ≥4.5:1，必要轮廓、焦点、图标与大文本 ≥3:1。
- **焦点是一条往返路径。** 从真实触发器进，Tab 与 Shift+Tab 均试；菜单/选项按角色导航。嵌套层一次 Esc 仅关顶层；关闭被守卫否决时内容、值和焦点保留。触发器被移除则回最近合理后继。非模态说明不造限焦；不额外注册全局监听。
- **IME 先选字，再执行业务。** 在聊天输入、命令框、重命名和设置字段用中文拼音打字；有候选窗时分别按 Enter 选字、Esc 撤候选、方向键翻候选和业务快捷键。合成期间不得发送、执行命令、切换场景、接受危险操作或关闭外层。结束合成的同一次按键不得冒泡再提交；下一次独立按键才按该字段约定处理。记录系统、输入法、按键、实际值及焦点；脚本派发事件不代替真机。
- **状态转换也要测。** 从成功 → 延迟 → 失败 → 重试 → 空/有数据走完整圈；受控值被宿主拒绝时不假装已变。忙碌、完成、失败各只在合适时机播报一次。减动效分别开系统偏好、应用偏好，任一命中都应直接可操作，不等动画结束。
- **环境维度。** 动效的改向与终态以 [Arc 动效规格](ARC_MOTION_SPEC.md) 为准；取样方法与几何目标见[对标与验收](BENCHMARKS.md)。在可用的 Paper / Obsidian / Prism 浅深模式、窄窗和桌面缩放下重复关键路径。不可选的皮肤、缺宿主能力或缺测试数据记为“受阻：原因”，不计为已验。

## 场景实操待补（A–E 交接）

以下是**待做**的验收分工，不是源码修改授权：A 负责壳、导航与首页；B 负责对话与检索；C 负责偏好、助理和资源目录；D 负责开发、远程与编排工作台；E 负责专用视图和跨棒复核。A 验快捷键只打开一个入口，B 验进入后的命令行为；共用原语若在最小组合也能复现，交标准件维护者，不在各页重复修。

按 [主导航清单](../../src/domains/contracts/primaryScenes.ts) 找主场景；设置从模态进，预览从右槽进，其余按所属工作流或宿主能力进。下表涵盖 `src/scenes` 首层的 15 个目录，**目录不等于独立路由**。壳层宽窄切换定位到 `src/shell/useShellPanes.ts`，预览解析到 `src/shell/sceneRegistry.ts`，窗口关闭与草稿保护到 `src/shell/useWindowLifecycle.ts`、`src/shell/useDraftUnloadGuard.ts`；同目录 test 文件是查找已有用例的线索，不作本次实操证据。

| 棒 / 入口（首层定位） | 待执行的任务与观察点 |
|---|---|
| A · 工作台 `src/shell`：AppShell、TopBar、SceneNavRail、Sidebar、SidebarAssistants | 在两个工作区间切换、筛选并置顶会话，检查长名、空结果和列表归属；从标题栏键盘进导航，再从窄窗 Sheet 选目标，查当前项与还焦。折叠固定侧栏后，指针探出临时栏再移入/移出，另用键盘显隐：临时栏不推正文，固定展开恢复栏宽；尚无入口记待接线。标题栏按钮不触发拖窗。 |
| A · RightPreviewSlot、SceneBoundary、DraftGuardDialog、shortcuts | 从回复链接打开只读预览，关闭再开仍是同一资源；试空槽、长路径、渲染失败与局部重试。脏草稿下尝试关窗再取消；断线时点一次重试只发一次请求。编辑中叠三条通知、移除中间一条：输入不失焦，每条只播报一次。 |
| A · `src/scenes/home`：HomeScene、OverviewMetrics、ActivityCharts | 选择 7 天再换范围，无遥测→等待→有样本→断连；核对当前范围唯一，无数据与零值不同，图表有文字等价，窄窗长数字/单位可读。 |
| B · `src/scenes/chat`：ChatInput、ModelSelector、AttachmentStrip、QueueStrip | 用 IME 选词后再发送，贴多行与长文件名，切模型/移除附件；延迟与失败时草稿和焦点可恢复，不双发；队列非空时可定位实际待发项。 |
| B · 同目录 MessageBubble、ThinkingDisclosure、VirtualMessageList、PermissionApprovalBar、RewindConfirmDialog | 测无思考/折叠/展开时同一段回复左缘，目标最大差 ≤1 CSS px；流式追加时上滚读历史，不自动拉回，代码与只读 diff 不撑宽正文。权限准拒各一次；回退确认先取消再确认，焦点回原操作或合理后继。 |
| B · `src/scenes/search`：CommandPalette、useSessionContentSearch | 从壳的 Ctrl/Cmd+K 进入，搜无匹配、换词、方向选择、IME 选字再 Enter；迟到的旧结果不得替代新词，Esc 仅退本层并还焦。 |
| C · `src/scenes/settings`：SettingsModal、PreferenceForm、ProxySettings | 从设置模态切页，临时预览皮肤不保存，再改值未存即退出；否决关闭后仍保值/焦点，不占右槽。试无效代理值、失败与重试，错误贴字段；长选项在自定义/原生选择器上按各自语义查。 |
| C · `src/scenes/assistants`、`src/scenes/memory`：AssistantConfigDialog、PersonaEditor、MemoryEntryEditor、MemoryActionDialog | 选带长中文名的助理 → 改人格 → 取消再打开，对象与原值不串；保存失败仍可编辑。检索记忆后换作用域，旧结果不得覆盖新列表；对记忆执行危险动作前读出目标，取消不删除。 |
| C · `src/scenes/sparks`：SkillsManagePanel、SkillMarketPanel、PackageImport、SparkInspector | 空市场、搜索无结果、导入延迟/失败分别复现；恢复后确认只新增一次，长包名、检查器与操作钮键盘可达。 |
| D · `src/scenes/editor`、`src/scenes/git`：FileTreePanel、EditorTabBar、GitChangesPanel、GitBranchesPanel | 打开两个同名深路径文件，改 A → B → A，草稿与光标可找回；关闭脏页签再取消。Git 先看空变更，再连续选两个变更，最终 diff 只对应后者；失败从当前对象重试。 |
| D · `src/scenes/terminal`、`src/scenes/remote-workspaces`：TerminalTabBar、SshConnectionDialog、RemoteFileBrowser、PortForwardDialog | 在两终端间切换并输入不同标记，只落活动终端，不触发外壳快捷键。远程连接先取消，再模拟认证失败、更正、断连重连；长主机/路径可区分。端口冲突时保留表单；证据遮蔽凭据。 |
| D · `src/scenes/super-agent`：MissionDagCanvas、MissionInspector、ApprovalQueueBar、QuickDispatchDialog | 分别打开空/大任务图，键盘定位任务与检查器；快速派发防连击，审批失败保上下文，成功与仍在执行可区分。 |
| E · `src/scenes/document-tools`、`src/scenes/visual-tools`：PlanViewer、ImageViewer、DataTable、MermaidViewport | 打开长文档、宽表、超宽图及无效资源；缩放和焦点不溢出主画布，失败有文字/替代视图。键盘滚到末端再退出，保留阅读位置。 |
| E · `src/scenes/desktop-surfaces`：toolbar、voice、verification、cards | 在具备相应能力的桌面宿主试工具栏、语音授权/拒绝和验证反馈；无能力环境另记受阻。不把录音仅靠颜色表意，失败能停/重试，通知不夺焦点。 |
| E · 跨棒复核 | 对 A–D 各选一条成功与一条恢复路径，补键盘、读屏、IME、窄窗、减动效记录；冲突按“原语能复现 / 仅宿主能复现”分派，不拿截图代替按键或读屏证据。 |

**回填格式**：棒 / 场景与部件 / 八态列 / 环境（宿主、皮肤、缩放、输入法或读屏器）/ 前置数据 → 实际按键或指针步骤 / 期望 → 实际 / 证据或受阻原因 / 下一位负责人。当前只有源码清点；未实操的格子一律保留“待验”。
