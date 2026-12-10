# web-ui-next · AI 写页守则

适用于本包全部新增与改动。施工规格、部件签名及验收矩阵见 [DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md)。**先查公开导出，再搭页面。蓝图中的拟建组件不是已经可 import 的组件。**

## 搭乐高，不复制控件

1. 先查 `src/ui/primitives/index.ts` 与 `src/ui/index.ts`；页面优先从 `@/ui` / `@/ui/primitives` 组合已有部件。布局、空态、连接反馈也先查 `ui/layout`、`ui/feedback`。
2. 禁止在 scene/shell 手搓散装弹窗、遮罩、菜单、开关、选择器或 Toast。缺件先在获授权的原语车道补标准件；无权限就列缺口，不在页面做临时副本。原生标题、段落、链接、表格等正确语义不必造空壳。
3. 坚守 **`@base-ui/react` + Tailwind v4 + Lucide**。shadcn 是源码入仓/组合规范；禁止混装或导入 `@radix-ui/*`、`radix-ui`，禁止 CLI 覆盖、引旧前端包或照搬带重依赖的效果模板。
4. 交互原语包 Base 或用原生 HTML；页面不另写焦点陷阱、文档级 Esc/外点监听。用 Base `render` 组合到一个可转发 ref/事件/ARIA 的宿主；不套两层 button，不仿造 `asChild`。
5. 每个可样式化的真实部件用稳定 kebab-case `data-slot`；无 DOM 的 Provider/Root/Portal 不添加包装节点。沿用 Base 的状态属性，不猜 `data-state`，slot 不塞状态、序号或业务 ID。
6. 具名导出组件和 props 类型；`variant` / `size` 用有限字面量与静态类映射，`cn(base, variant, size, className)`。保留原十个家族的模块路径、barrel、子部件、类型、默认值、受控/非受控及回调/关闭守卫；新选项只能向后兼容。

## 空间、皮肤和正文

7. 左栏 `bg-sidebar`，主画布 `bg-canvas`，可选只读右槽 `bg-surface`；浮层 `bg-surface-elevated` + `--flint-hairline`，不把三栏做成三张悬浮卡。复用 SidebarFrame / SplitPane；设置用居中 ModalShell，不占右槽。标题栏动作保留 no-drag。
8. 只消费 `tokens/tailwind.css` 暴露的角色：如 `text-text`、`text-text-muted`、`border-border`、`bg-accent text-accent-fg`。禁在组件/页面写 hex、固定白底黑字、固定灰阶或以 `dark:` 补救；不绕过 skinProjector 按皮肤名写分支。
9. 正常文字/placeholder ≥4.5:1；大字、必要图标/边界/焦点 ≥3:1。按实际背景测透明度合成，不凭肉眼判 muted 合格。选中/危险/错误不能只换色。不得移除可见键盘焦点。
10. **回复正文用同一条左基准线。** 思考开/关/展开都不得给正文加 padding、margin 或单独的缩进列；思考折叠图标外挂共用左侧留白区，正文是思考块的兄弟。窄窗也不能例外。
11. 沿用本包字体栈、4px 主间距网格和蓝图字号/行高；Lucide 具名导入、currentColor，常规 14/16、标题 20，strokeWidth 分别 2 / 1.75。图标-only 按钮有名字，命中区至少 24×24；Tooltip 不能代替 label。

## 动效与交互

12. 优先复用 `src/ui/motion`（待建）或既有 `tokens/motion.css`。只许 TextShimmer、BorderBeam、NumberTicker、SlidingPill、AnimatedCollapsible、CardHighlight、EnterTransition 七种配方。静态能表达的状态不额外动画；不得为它们加动效包。
13. 禁全屏粒子/星空、大面积模糊光斑、常驻 `will-change: transform`、整列文字缩放、空闲常驻 `requestAnimationFrame` / 定时轮询。动画只在可见且有状态变化时运行；离屏、后台、卸载即清理。
14. 系统 `prefers-reduced-motion: reduce` **或**应用 `data-flint-reduced-motion="reduce"` 命中即显示静态终态；CSS、JS 都必须遵守。不靠动画完成事件决定能否操作。
15. 决定角色再选件：命令用 Menu/Command，选择值用 Select，危险确认用 AlertDialog；不用 tooltip/悬停承载唯一操作。复用壳层快捷键、通知入口与草稿守卫，禁止重复注册。
16. 保留 Tab/Shift+Tab 顺序、复合控件方向键、模态限焦/返回与 Esc 只退顶层；IME 合成中不执行命令/提交/误关。所有开关/输入/只图标动作有可访问名称，错误与字段关联，动态状态只播报一次。

## 交付前

- 查旧导入与 props 仍能类型检查；检查默认、受控拒绝、禁用、焦点/还焦、键盘与指针等价、错误/空态。不要用 DOM 快照证明键盘行为。
- 查 Paper / Obsidian / Prism 的浅深模式、减动效双入口、窄窗与桌面缩放；未接入的皮肤或未运行的真机项标待验，不声称通过。
- 比较有无思考、展开与折叠时同一段正文起点；确认内容和 focus ring 不被裁切。超出本车道的修复只记录交接，不顺手改别人的文件。
