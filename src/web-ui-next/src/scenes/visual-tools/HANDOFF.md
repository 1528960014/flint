# G/V · 车道 ⑤ 接线说明

**交付的是组件，不是已上线的入口。** 组合根从 `@/scenes/visual-tools` 注入渲染回调；聊天、Markdown、编辑器和右槽不横向 import 这个 scene。不需要独立路由、第二套编辑器或启动期 RPC。

## 入口

每项均有具名组件、同名 `…Props` 类型和 `load…(): Promise<{default: Component}>`。只在需要显示时挂载在 Suspense 下。不要在注册表初始化时调用 loader。

| 入口 | 输入 / 宿主职责 |
|---|---|
| `MermaidFenceBlock` | `code, isStreaming, fenceClosed, scope?, onEdit?`。传原始 fence 是否实际闭合，不能由“流已停止”反推。流式/断流只显示源码，架构 Bento 不载图库。`scope` 是宿主给的 owner/workspace/session/turn；无 scope 可渲染但不缓存。编辑动作仅回调源码，由组合根打开**主槽**并按原文档版本保存。校验、模板、SVG 和 PNG 在 `domains/visual-tools/mermaid/mermaidService`，文件下载/另存不在此服务内。 |
| `VisualAnswerView` | `reference, history, title?, placement?, onFollowUp?, figure?`。传封存来源或真实生产回执，不能传本机路径。筛选、选区、图例、键盘数据表、对比图、原生 widget 与静态 HTML 在本岛内分流；只有可执行 v2 文档进入 Figure。`onFollowUp(origin,prompt)` 是用户点选后的宿主意图。右槽传 `placement="right"`。 |
| `GenerativeWidgetView` | `origin, app, isStreaming?, lifecycle?, receipt?, persistedState?, replay?, placement?, onExpand?, onStateChange?, onAction?`。app 是产品 catalog 的原格式，不是 JSX。不要在半个对象上启动 parser。HTML 卡使用无脚本 iframe；不支持的版本/组件给诊断和原文。 |
| `FigureSandboxFrame` | `origin, source, title, placement?, initialState?, bindings?, resourceApi?, inspectionId?, onInspection?, onSaveState?, onFollowUp?, onOpenExternal?, onOpenMain?`。只给**已按来源解析、确属可执行 Figure**的内容，不能用作通用 Markdown/HTML 预览。`right` 或 `inspection` 没有状态写入、追问、外链或实时资源能力。 |
| `LiveResourceBinding` | 可独立注入或由 Figure 来源面板使用。`api, format: 'json' 或 'file', onData, onClear?, intervalSeconds?`。如注入右槽只读 Figure，不传实时数据能力。 |

## 来源和回放

- `VisualOrigin` = `ownerId, workspaceId, sessionId, turnId, itemId, revision`，子代理再带 `subagentSessionId`。这些是**宿主身份**，不能从 markup 或作者的 app id 推断。
- 用 `domains/visual-tools/visual/reference` 的 `visualReplyParts` / `readVisualReference` 切分标记。`replyFigures.missingReplyFigures(scope,replyId,history)` 仅为空缺标记的最终完成回复枚举封存或已提交的 v2 引用。不要遍历工作区找同名 HTML。
- `VisualReference` = scope + 保留 URI `uri` + `replyId` + 可选 `receiptId`。`VisualHistory` 是 owner/workspace/session 元数据和**同一个** `turn`（`id,status,modelRounds[].items,publishedFigures?`）。保留原始顺序、回复 ID、子代理/imported 标记、工具成功位、调用与回执 ID、完整 input/result 和 UTF-8 字节数。只有归属可证明时，才把新的 `toolInput/toolOutput` DTO 映射成此形状；仅剩展示用摘要时返回缺失，不补造成功回执。
- 主代理最终回复可读 `publishedFigures[uri]`；墓碑、截断为过期。早期回复或显式 receipt pin 只看锚点前的 Write/Edit/CallDeferredTool。已检查绑定优先；不完整的旧绑定只使用生产边界前、同生产者的精确工具参数、同 URI 边车或 library 文件。**从不调用历史工具重算。**
- GenUI 展开时直接传 `onExpand({app,origin,replay,placement})` 的 replay；同时转交同一 lifecycle/receipt 和允许的回调。右槽可浏览，不能提交状态或 action。重开记录是 `GenUIStateSnapshot = {origin,definitionKey,values}`，definitionKey 用 `genUIContentKey(app)`。持久化由宿主接 `onStateChange`，不要把同名 app 的状态注入另一个回合。已验证送达需要 `{origin,verification}` 与定义相符，不以 React mount 成功代替回执。
- Figure 的 `initialState = {origin,value}`；可注入来源绑定的持久化端口，缺省只读写该精确 origin 的本地 32 KiB 小状态。若有旧状态键，必须由宿主证实精确映射；没有 basename、最近文档或“当前对话”探测。接收过实时数据的 frame 不再向历史持久化状态。

## 能力、资源和隔离

- 只有 `@/daemon-sdk/domains/visual-tools/resources` 的 `createResourceApi(lease, ownerRpc?)` 接 transport。lease 由组合根根据**当前授权**提供：owner、workspace、本机/peer 控制面、执行面、撤销 signal、`assertCurrent`、`allowsServer`、`allowsResource`。peer 必须有绑定到 owner 的 transport；SSH 执行面拒绝。无可证明的 workspace 资源授权时**别传 API**。get_mcp_servers 是全局目录，传了 workspaceId 不表示获得授权。
- 只有用户浏览、选中 server 和已列出的 resource 后才读取：`get_mcp_servers` → `list_mcp_resources` → `read_mcp_resource`。JSON ≤32 KiB，文件 ≤256 KiB（检查解码后的字节）。取消、隐藏、离屏、设备切换和卸载会停止刷新或丢弃迟到结果。切设备同时撤销旧 lease；不可复用同一个 api 改内部 owner。
- 静态文档：DOMPurify + 无脚本、无端口的 sandbox。可执行文档：外/内两层 opaque frame，仅 `allow-scripts`，无 same-origin，无宿主 bridge。外层校验内层 WindowProxy/origin，只转移一次初始端口；宿主再校验 source/origin/nonce/单端口。后续仅接收有 schema 及字节上限的消息。历史 Tweak / 来源 / layout / annotations 名称是展示协议，不是工具调度。外链和追问都先在宿主显示，不自动导航或发送。
- 运行时依赖为仓内已安装的 Mermaid **11.12.2**、DOMPurify **3.5.0**、ECharts **6.0.0**、Zod v4、OpenUI **lang-core 1.0.2**。React 视图用现有 Base UI 原语；未依赖 react-lang、Radix 或第二份 React。KaTeX 只在数学组件使用。catalog 为 `src/shared/generative-ui/catalog.json`。不要在主入口预取这些模块。
- ECharts 宿主按编译后的 option 选择纯 installer + SVGRenderer；guest 才读完整发行件。Mermaid standalone 和 guest ECharts 有固定 SHA-256，升级时须核对内容。`third_party/visualize/atlas` 七个本地 Natural Earth 层由区域地图 worker 按需读取并核摘要。没有街区底图快照时报错，不联网查地名。
- `scripts/visualize-runtime.json` 固定的 20 项中，当前目录有 10 项且字节摘要匹配。缺 1.6.5/1.8.1 两组 chart entry/element/runtime，以及 calendar、waterfall、flame-chart、stack-trace 四个旧 guest 脚本。引用这些字节的 Figure 会报缺失；这**不影响**已实现的声明式同类 widget。不要把 CDN 或同名其他版本当作修复。

## 验证与剩余闸门

在 `src/web-ui-next`：
- `pnpm type-check`
- `pnpm exec eslint src/{scenes,domains,daemon-sdk/domains}/visual-tools`
- `pnpm exec vitest run visual-tools --maxWorkers=3 --reporter=dot --no-color`
- `FLINT_CHROME=<Chrome 可执行文件> PUPPETEER_ENTRY=<已安装 puppeteer-core 的绝对路径> node src/scenes/visual-tools/__tests__/browserSmoke.mjs`。临时 profile、loopback Vite middleware，不使用真实会话，不打包。

定向测试含 fence 中断/重试/还焦、静态和 JSON 不启动图引擎、作用域冲突、错误字节数、旧边车、右槽禁写、到期/撤销、非法端口/消息、图表选区、表格替代、GenUI 回执与状态重开。真实 Chrome 金样含皮肤切换、SVG/PNG、opaque Figure 中的实际图形/Tweak/本地检查、区域投影与缺底图失败，以及宿主 SVG 图 dispose。皮肤标签和减动效输入测试**不等于**完整视觉/读屏验收。

⑤ 仍需用生产 Electron 测：聊天 fence/标记注入 → 右槽只读 → 主槽编辑和还焦；旧会话离线恢复及 local/peer 真授权；file/protocol 下资源及 worker 读取；生成宿主的 `figure-check` 请求/id/result；断线/重连/重启；窄窗、缩放、读屏和实际对比度。最后在获得许可后检查 manifest/实载冷启动预算和公共入口重库 0 B。本车道未改壳、依赖、锁文件、Vite 或 SDK barrel，也未以开发服务器代替这些验收。
