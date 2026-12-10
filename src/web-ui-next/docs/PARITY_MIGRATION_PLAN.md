# web-ui-next 平替迁移蓝图：八个重型/长尾模块与漏网场景

**交付物是施工单，不是切流验收报告。** 建议保留八项用户能力；先复用持久化、宿主路由和安全边界，再替换 UI。**不整包搬旧前端；不以能打开窗口、看见按钮、RPC 已注册代替操作成功。** 最先并行做文档/图形适配与远程/窗口契约验证，最后由一个集成所有者接入。SSH/Peer、独立卡窗和写回文件，在负例及真宿主验收前均不解除 Next 现有保护。

**证据边界。** 下文 `O/` = `src/web-ui/src/`，`N/` = `src/web-ui-next/`，`R/` = `src/crates/flint/daemon-rpc/src/`，`E/` = `src/apps/electron/src/`。依赖依据旧/新各自 `package.json`，不是锁定的安装树。只读指定树（包括已有的 Next dist），没有安装、构建、运行设备或调用生产服务。**实**＝在允许的源码中能追到执行分支；**条件**＝依赖平台/权限/服务、只完成部分路径或还缺桥；**无**＝未见该用户入口或契约，不指整个仓库从无此能力。标“实”仍须集成测试。D 减法只针对重复实现或经确认退役的旧入口；移走仍可达的能力必须给替代路径和单独批准。

**拍板次序**
1. **可先做**：只读 PDF、Markdown 往返核、Mermaid/声明式图表、设备目录和卡/录音的受限 UI；不等后端补齐才开工。
2. **不能只改 UI**：PDF 文件比较后写与上传游标、SSH 真实隧道和远程 PTY、standalone Peer 的远端目录 RPC。三项分别有源码级反例；写回/控制保持不可用直到验过。
3. **切流前必须实测**：首屏 7 MiB 预警 / 8 MiB 硬顶只是大小门；还要同机测冷启。卡窗不能启动主壳，配对/录音须在真设备取回执。

[矩阵](#matrix) · [八项链路](#paths) · [遗漏清单](#long-tail) · [首屏预算](#budget) · [并行派单](#lanes) · [计数口径](#counting)

<a id="matrix"></a>

## 总览矩阵

**策略**：A 原生轻量重构 + 独立 lazy chunk；B 提取纯核/适配器 + Base UI 新壳；C 独立懒载子包或经过验证的 Spark/沙箱；D 有替代才淘汰。后端列区分 daemon 与 Electron；「通用 invoke」只指受信 main 渲染器经 preload/main 访问 daemon，不延伸到卡窗、网页、guest 或手机。

| ID / 保留能力 | 旧文件/行（测试文件/行）；源码 KiB | 旧重依赖/成本；拟议按需体积预算¹ | daemon；Electron；Next 现状 | 策略/派单 |
|---|---:|---|---|---|
| P PDF 阅读/批注 | 17/3,230（7/1,181）；142.0 | `pdfjs-dist@5.4.624` + worker，`pdf-lib@1.17.1`；读/导出/worker JS 合计先设 **≤4 MiB**，字库等另计 | base64 读实，CAS/分块协议不等价；主窗另存到选定路径；Next 只有文本/Diff | **B** 核 + **C** PDF 岛；① |
| M 富文本/Markdown | 48/11,898（10/2,036）；405.2 | `@tiptap/* ^3.20.4` + PM/Markdown 转换链；所需富文本引擎与转换 JS **≤2 MiB** | 本地编辑，保存/AI/图片才跨宿主；Electron 通用桥；Next Markdown 展示及代码编辑非所见即所得 | **B** 往返核、双模式；① |
| G Mermaid 编辑/预览 | 15/3,086（4/409）；102.6 | `mermaid ^11.10.1`、`dompurify 3.5.0`；常用图种首次打开 JS **≤3 MiB**，长尾图种分列 | 本地解析/SVG、PNG；文件/下载用既有端口；Next 预留 chunk 名而非 renderer | **B** 解析/净化 + **A** 交互；② |
| V ECharts/VisualAnswer/GenUI/Widget | 132/16,984（24/2,921）；818.2 | `echarts 6.0.0`、`@openuidev/{lang-core,react-lang} 1.0.2`、`zod ^4.6.7`、另有离线 Figure 资源；常用图首开 **≤1.5 MiB**、GenUI **≤1 MiB**，guest kit 独立核算 | 图表渲染不需 RPC，绑定/交互/快照另论；Electron 不给 guest 完整 bridge；Next 有通用卡/Markdown 但不是这些协议 | **B** 声明式图/表单，**C** 可执行 Figure/Widget；② |
| S SSH 工作区 | 47/12,252（15/4,366）；507.1 | 不加 ssh2；远端终端复用 Next 已声明的 `@xterm/xterm`、fit/WebGL，新增重引擎 **0 B** | SSH/remote FS 条件可用；转发仅登记、远程 PTY 明确拒绝；Next 认识 remote 身份但不提供整套管理 | **B** 身份/事件状态机 + **A** 管理页；③ |
| R Peer/手机远控 | 58/13,019（23/5,218）；557.6 | 无前端 SSH/Relay/二维码重 SDK 需要迁入；二维码以实际配对回执为准，新增重引擎 **0 B** | 官方在线邀请有实现；standalone HostInvoke 不提供远端目录；Next 无设备面选择/配对全链 | **B** transport/capability + **A** 设备目录；③ |
| D 桌面卡/便签/工具条 | 30/6,121（10/1,594）；227.8 | 主体平台 API，基础窗新增重引擎 **0 B**；chart/custom 模板按需且不可从主窗静态引入 | 卡数据归 daemon、窗口生命周期归 Electron；PiP 不是 toolbar；Next 主入口无卡 ID 分流 | **A** 轻窗 + **B** 模板/几何，custom 用 **C**；④ |
| A 语音/快捷听写 | 15/3,920（2/177）；123.7 | Web Audio/WAV，不向 renderer 搬 ASR；新增重引擎 **0 B**，本地模型为 daemon 按需资源（不计 npm） | STT/词表/模型准备有条件；录音/授权在渲染设备；Next 有三项偏好/模型只读状态，缺录音与完整配置 | **A** 采集 UI + **B** 手势/PCM/状态机；④ |
| 9 漏网场景普查（不重复求和） | scenes 689/147,378；tools 418/78,157 | `modern-screenshot`、`yaml`、可选 KaTeX；Next 已有 Monaco/xterm；只在对应意图加载 | HTML 协议、Cron、快照、Agent 与搜索等就绪度不同，见[逐场景清单](#long-tail) | **A/B** 接活功能，**C** 隔离可执行内容，**D** 合并重复入口；⑤统筹 |

¹ **数字含义不能互换**：源码 KiB 是此次实测；四组 MiB 是建议的**异步 raw JS 工程预算**，不是 npm tarball、解包体积或构建实测，亦非完整离线资源上限。白名单内的两个 manifest 没有模块字节表，已有 Next dist 没有这四套引擎的产物；旧 node_modules/dist、锁文件及外部下载不在审计证据内。预算触线就公布「引入前后增量、共享依赖去重、首开单功能、全图种/worker/字体/资源、磁盘与传输」分项，选择精简/隔离或请用户批例外，不能编造精确包重。八项冷启重依赖增量一律 **0 B**；新增 UI 代码不等于 0 B。

<a id="paths"></a>

## 八项用户路径：可复用的核、真正缺的最后一步

### P · PDF：同一文档的查看、批注、写回与下载是四件事

- 旧 `tools/editor/components/PdfViewer.tsx`、`pdf-review/{PdfReviewEditor,PdfReviewLayer,PdfReviewSession,pdfReview,pdfReviewGeometry}` 与 `LatexEditor.tsx` 组成阅读/编辑链；不是把 PDF 塞在 iframe。保留分页缩放/旋转、坐标换算、Highlight、Text/回复、Ink、删改及撤销重做。存储用 **PDF 用户空间点**；缩放不是重新锚定，编译后 fingerprint 变了必须提示人工确认，不许自动“对齐”。
- 以 `PdfReviewSession` 为每个 EditorDocument/源路径的保存参与者；保留版本化 sidecar/加法字段、草稿和 Save All、序列化写入与 expected hash。回执丢失先读回自己最后尝试的内容；真冲突暂停，明确选本地覆盖该版本或加载主机版本；损坏/未来格式只读，不以空笔记回写。导出只替换本工具标记的 PDF 标注，保留第三方标注和表单，可重开嵌入的 review；加密/不可解析时保留 sidecar，不生成假“成功”的批注副本。
- **分主机的两个保存按钮**：workspace 保存走 document 绑定的 host adapter 与分块/CAS，`infrastructure/file-export/savePdfFile.ts` 的导出才是 controller 的另存/浏览器下载。Next 仅有 Monaco 文件页与只读文本/Diff 槽；不能拿文本 read/write 转二进制。PDF.js reader + worker 仅 PDF 路径加载，pdf-lib 在嵌入批注读写确实需要时再加载，保留 worker/字体/CMap 的本地 URL。
- **协议阻断，可独立复核**：[R/filesystem.rs：最终读写 handler](../../crates/flint/daemon-rpc/src/filesystem.rs#L2428) 的 `read_file_content` 支持 `encoding:"base64"`；但本地 `write_file_content` 做 atomic write，SSH `SshFileOp::Write` 也未携带/比较 `expectedHash`。原子替换不等于比较后写。[旧 uploadBytesToHost](../../web-ui/src/infrastructure/files/controllerFiles.ts#L107) 要的是 **begin/append/status/finish/cancel + transferId/nextOffset/totalBytes/completed + SHA-256/expectedHash**；[daemon workspace_file_upload](../../crates/flint/daemon-rpc/src/infra_ext.rs#L6558) 则是 **begin/write/finish/cancel + uploadId/bytesWritten/status**、本地 staging 文件 rename。不是更名适配就安全，不能对现有 daemon 试发未知 action，也不能先读哈希后盲写。先补同语义的宿主端口（含 SSH/Peer capability、限额和断线清理），否则只读或明确另存至观看设备。Electron 主窗有 `flint:dialog:save` / `flint:fs:write-file`，不等于 workspace CAS。
- **验收**：用混合尺寸多页、横竖旋转、文本选择/复制权限及密码 PDF 验证 25–400% 缩放、近页渲染；批注重开 `<源路径>.openbitfun-review.json` / `*.annotated.pdf`、外部阅读器能见标注。并发两作者只能一人成功；断在 append 后重连续传不重复，切异机同路径不会写错。LaTeX 的 `compile_workspace_latex` 在 `R/infra_ext.rs` 启动本机 pdflatex/xelatex，需 PATH 工具链；无工具显示日志，不去 controller 编译远端源。

### M · MEditor：保真是打开旧文档后的第一次「保存」

- `O/app/components/panels/base/FlexiblePanel.tsx` → `MarkdownEditor` → `meditor/components/MEditor`：`ir` 用真实 Tiptap/ProseMirror，`edit` 是源码模式，另有崩溃时仍可编辑源码的 fallback。PlanViewer、CreateAgentPage、AssistantConfigPage 都消费此核。保留选区/剪贴板、行定位、撤销/重做、markSaved、相对路径图片（由原宿主解析）、外部磁盘变更和脏文档关窗守卫。
- `utils/tiptapMarkdown.ts` 的 **lossless / canonicalizable / unsafe** 判定、块 ID、frontmatter/换行符、task list/details/table、软换行、raw HTML、数学/源码块及 Markdown 剪贴板比工具条更应先迁。磁盘仍是 Markdown；不可保真的内容显式走源码/只读渲染，不把 PM JSON 或重新序列化过的 HTML 覆盖原稿。raw 解析是保真机制，不是许可执行 HTML。
- **依赖申请（同代兼容后锁定）**：`@tiptap/core`、`@tiptap/react`、`@tiptap/pm`、`@tiptap/starter-kit`、`@tiptap/extension-details`、`@tiptap/extension-link`、`@tiptap/extension-placeholder`、`@tiptap/extension-task-item`、`@tiptap/extension-task-list`（旧均 `^3.20.4`）；复用 `remark-gfm`；按保真核直接 import 新增 `unified`、`remark-parse`、`remark-rehype`、`remark-stringify`、`remark-math`、`rehype-raw`、`parse-entities`、`unist-util-visit`，类型用 `@types/mdast`（开发依赖，如显式引用）。Plan 元数据另用 `yaml`；展示数学可另按需 `katex`，不绑基础编辑。Next 当前的 MarkdownRenderer、PersonaEditor 和 Monaco 不能据此算 MEditor 已迁。
- **RPC/验收**：文件经 document port，inline AI 带 `requestId` 调 `editor_ai_stream` / `editor_ai_cancel`，在发起前订阅 `editor-ai://text-chunk`、`editor-ai://completed`、`editor-ai://error`，按当前选区/文档版本纳入预览，用户才决定应用/丢弃。`R/chat_ai.rs` → `chat_ai_streams.rs:run_editor_ai_stream_once` 有 provider 与取消路径；未配模型为 error，不写入占位文字。以 `tiptapMarkdown.roundtrip.test.ts` 的文档作 golden：未编辑原文不变；只改一块不损邻块/未知字段，IME、粘贴链接/表格、外改冲突、切 pane、取消后迟到 chunk 不破坏草稿。

### G · Mermaid：编辑服务不等于独立场景

- `O/tools/mermaid-editor/` 自身只有 appearance、Service 和测试；有 `validateMermaidCode`、默认模板、SVG/PNG 导出 API，不据此虚构单独路由或已挂出的导出按钮。实际展示在 `infrastructure/markdown/MarkdownRenderer.tsx → MermaidBlock → MermaidViewport`，另有 `tools/editor/languages/mermaid.language.ts`。先接 Markdown fence，需编辑时复用主槽源码编辑器，以明确的编辑动作提交变更；不要再建第二个 Monaco。
- 保留 streaming 只显示源码、完成才 parse，适合架构树的原生 Bento ↔ diagram，显示/复制源码、平移、缩放、Fit/全屏、错误文本。Service 动态加载 Mermaid，按皮肤重新 initialize，严格安全级别、禁 HTML label，foreignObject 文字转 SVG text，再经 DOMPurify SVG profile 清洗。用稳定的文档版本/皮肤 revision 作有界缓存；不要全局 startOnLoad 扫描页面。
- **RPC/验收**：解析/模板/渲染/PNG canvas **无 daemon 依赖**，文件保存/另存才用 P 的端口。Next `ui/markdown/codeFenceGuard.ts` + Shiki 是流式代码基座，不是 Mermaid 引擎。测试未闭合 fence 零重请求；闭合成功或明确报错、改错可重试，Bento 不请求图库；恶意链接/标签不执行，换皮仍有标签；缩放不劫持聊天滚轮，全屏 Esc 还焦，导出 SVG/PNG 可重开。

### V · 不是一个「图表组件」：至少三种渲染契约

| 面 | 旧活入口、数据和交互 | 下一步与 RPC/安全验收 |
|---|---|---|
| 对话 VisualAnswer | `O/flow_chat/components/FlowTextBlock.tsx` lazy 导入 `tools/visualize/VisualAnswer.tsx`。识别 `openbitfun://current-session/artifacts/visualizations/…`；`writeSnapshot.ts` 按回合/写入回执取版本，不按 basename 猜。含表格/日历/堆栈、图层/模拟、图表联动、快照和过期/缺失状态。`VisualChart.tsx` 从 `echarts/core, charts, components, renderers` 注册 SVGRenderer。 | 纯解析、schema、布局/选择与受控图分离。ECharts 按所用图种/组件注册，普通表格或静态 SVG 不装载 ECharts。重开会话时图来自对应回合，不从“最新本机路径”补洞；选区、皮肤、resize/dispose、纯键盘表格替代均测。 |
| 可执行 Figure / Widget | `CodexFigure` + `codexFrameDocument`、`cachedVisualRuntime`：历史离线资源、图/地图、检查、绑定、按轮持久化状态；安全域不同于主文档。旧宿主模块化图之外，guest 还会动态取 **`echarts/dist/echarts.min.js?raw` 全包字符串**。 | 单独的无宿主权限 guest；`sandbox="allow-scripts"`、opaque origin、限制 CSP/出网、本地固定资源完整性、校验 frame/source + MessageChannel、消息 schema/字节上限；不放宽主窗 CSP、不加 same-origin、不透传任意 invoke。guest 专用全包/图集单列异步账，不禁止历史图却偷偷改成截图。旧 `infrastructure/api/adapters/figureInspectionBridge.ts` 接 `figure-check` 并回带 id 的 result；生产端能否从 Electron/daemon 发起并消费检查需专门联调，渲染通过 ≠ 宿主验收通过。 |
| GenUI / GenerativeWidget | `flow_chat/components/GenerativeWidgetInline.tsx` 和 `FlexiblePanel` → `GenerativeWidgetPanel` → `GenUIApplication`。有 `openui-lang` 声明式解释及 `html-document` 静态文档；libraryId/revision、state、streaming、完成/失败与 verification 回执有独立语义。 | 迁 `genUIContract/genUIState/genUIInteractionState/genUIOpenUI` 的格式和回放，而非把任意文本当可执行 React。静态 HTML 走 sanitizer/隔离展示；schema 未知、截断、无 library 应可查看文本/诊断，不显示“已送达”。验证 inline → 面板 → 恢复仍对应同一 origin/状态；OpenUI UI 包若不兼容 React 19 或夹 Radix，保留 lang-core/语义核、用 Base UI 实现所需组件，不强装第二个 React。 |

**宿主数据**：`LiveResourceBinding.tsx` 区分 local/peer 目录，显式选 server/resource；`get_mcp_servers/list_mcp_resources/read_mcp_resource` 经 `R/extensions.rs`（列表可能缓存，读需可用连接），不是“任意读文件”。保留 workspace/owner 校验、旧的 JSON 32 KiB/文件 256 KiB 上限，切设备/取消时丢弃迟到结果。旧组件 import 的共享 catalog/固定资源清单不在本次白名单内；只确认消费点，不声称依赖资产已搬齐。若走 Spark，必须能读旧 URI/回执、离线回放、同等沙箱/操作；做不到就保留内置懒载，不以 Spark 化为删除理由。

### S · SSH：连接、文件服务、PTY、转发四个就绪位

- 入口是 `O/features/ssh-remote/{SSHConnectionDialog,SSHAuthPromptDialog,SSHRemoteProvider,RemoteFileBrowser,PortForwardDialog}`、`WorkspaceSourceSelector` 与设置/工作区菜单。覆盖保存/测试/删除、SSH config hosts、密钥/Agent/密码 UI、跳板、Docker/WSL、断线重认、远端目录/上传下载（`upload_progress`/`download_progress`、取消）、最近工作区和状态徽章；终端 loopback 链接可带出端口窗口。异机目录必须来自该连接，不可调用本机目录选择器替代。
- **连接/文件：条件实**。旧 `sshApi.ts` → `R/remote_spark_voice.rs:register_ssh_and_remote_fs_commands`：`ssh_{save_connection,test_connection,connect,is_connected,get_server_info,disconnect}`、`remote_{open_workspace,read_dir,read_file,write_file,get_tree}` 等；真实 OpenSSH probe 与 Local/Docker/WSL 分支分开。成功响应看 `success` 与 `connectionId`，不能只看 Promise resolve。`build_ssh_base_args` 用 BatchMode、identity file、ProxyJump；保存密码标记/表单显示不证明支持交互密码、passphrase 或每个高级选项。逐认证方式验，不把密码/私钥写进前端持久化/日志。
- **两套文件通路不可混判**：`R/filesystem.rs:ConnectedSshFiles` 按注册 workspace/显式 connection scope 解析，要求活动的 core SSH manager 和 file service；没有就报错，`ssh_is_connected` ≠ 文件服务可用。Next `daemon-sdk/domains/workspace.ts` 能识别 remote、文件 UI 可传 scope；`app/App.tsx` 明确拦 remote git/terminal/sparks/super-agent。这是防误用，不是完成了管理 UI。
- **两个硬阻断**：[R/terminal.rs：create_session](../../crates/flint/daemon-rpc/src/terminal.rs#L2160) 对非空 `connection_id` 明确返回不支持；一次 `remote_execute` 不是交互 PTY。`R/remote_spark_voice.rs:ssh_list_remote_listening_ports` 可探测远端监听，但 [ssh_start_port_forward](../../crates/flint/daemon-rpc/src/remote_spark_voice.rs#L5381) 仅分配端口/造记录写 `ssh_forwards`，`stop` 移除；此分支未见持久 listener、SSH 隧道/数据泵。主窗 Electron 提供通用 invoke/文件对话框/打开 URL，不会补齐 PTY 或转发。须有单独宿主修复单，不向终端偷偷传空 connectionId，不因有 forwardId 就提示 URL 可用。
- **验收**：用本机与远端同名不同内容目录，重连后列树/读写/传输取消只影响正确主机；本机模拟不作 SSH 验收。PTY 给出可识别远端工作目录、双向 I/O、resize/退出事件；转发从本地通过端口实际读回远端标识，冲突可诊断、停止后不可达，默认 loopback，暴露 LAN 需明确同意。失败/断网不保留绿色“已连接”。

### R · Peer / 手机：账号在线、扫码配对、设备控制与后台目录分四层

- 旧入口 `O/app/components/NavPanel/sections/devices/DeviceWorkspaceSections.tsx`：当前设备渲染活工作区，其余设备展开才取只读目录；打开意图激活目标面。保留固定排序、在线/断开/拒绝、分页历史、标记已读、切设备/登出撤销订阅。`deviceSurface.ts` 的 surfaceId + epoch 防迟到事件，`PeerConnectionManager` 管握手/keepalive/重连，`deviceCatalogTransport.ts` **不是**全能 invoke：后台只读 ping/open workspaces/persisted sessions page，加非常窄的已读写入；其他变更先激活。原生 picker 选的是当前设备路径，不代表能列出手机/远端的目录。
- **实际可见 vs 声明**：`RemoteDevicesSettingsPage` 展示状态/允许远控开关，也管理 SSH；`RemoteConnectAPI.ts` 另有 `startConnection`、`qr_data/qr_svg/qr_url`、bot 配对码。按旧 O 树的生产调用点未找到挂载 `remoteConnectAPI.startConnection` 的扫码面板，不能宣称它已在旧桌面设置完整可用。用户要求的扫码/手机体验列为**显式补齐**，不是移植一个不存在于此树的相机组件；手机端消费者不在审计范围内。
- **传输矩阵**：`remote_connect_{get_methods,start,status,set_allowed,stop}`、`account_list_devices`、`account_device_rpc`、`account_subscribe_session` 等在 `R/remote_spark_voice.rs`；监听 `remote-connect://status-changed`、`account://device-presence`、`relay://session-ready` 等。在线官方邀请可由 `relay_bridge.rs` 起真实 relay；离线官方路径可能返回占位 URL，LAN 路径拼地址，bot 分支返回码，`WaitingForScan` 不是有客户端。状态可能混合持久化布尔与 live snapshot，离线订阅甚至会发 `live:false` 的 ready。禁止凭“available: true”、二维码图片或订阅 ID 解锁控制。
- **控制面阻断**：`account_device_rpc` 指定 targetDeviceId + commandJson，经在线 relay；standalone daemon 作为**被控 host** 的 [execute_control_remote_command](../../crates/flint/daemon-rpc/src/relay_bridge.rs#L1122) 只接 `HostInvoke(peer_control_attach/detach, peer_mode_ping)`，其他 HostInvoke 明确拒绝；另有独立的设备事件/stream/ExecuteOnDevice 分支，不能概括成“所有 Peer 命令都不可用”或“任意 RPC 可转发”。远端 `get_opened_workspaces/list_persisted_sessions_page` 和历史源（`SessionHistorySource::Unavailable`）须能力协商与宿主补单。控制已有能力的另一类 host，也必须按该端能力实测。Next 的本机 workspace hydrate/Slipwing 设备控制设置 **不构成 Peer 模式**。
- **验收**：两台设备和一部手机：允许 → 获取真实邀请 → 扫码/确认 → 双端看到同一已授权设备 → 读取该端已知目录/会话 → 撤销后请求被拒。测试邀请超时、旧 QR、离线伪邀请、token 失效、host 拒绝（非网络错误）、同路径不同设备、切换时迟到回复；无 scope 能力只显示不可用，不降级到本机，pairing secret 不进日志/截图。若宿主只给文本不提供可扫载荷，显示受限/明确复制链接；如确需新增本地 QR 编码库单独审批，不从公网制码。

### D · 悬浮工具条不是子窗；便签是卡片模板而非另一套笔记库

- **两种入口**：旧 `O/main.tsx` 在主应用 import 前按 `openbitfunWindow=desktop-card` 分流；卡窗子树 `app/components/DesktopCard/DesktopCardWindow.tsx` 读取/校验 cardId。note 为文本模板，另有 countdown、checklist、progress、metrics、chart、cronJob、custom（`DesktopCardCustomFrame` 无同源的 allow-scripts 沙箱）；卡管理在 `DesktopCardsSettingsSection`。主窗的 `flow_chat/components/toolbar-mode/ToolbarModeProvider` 则保存 normal bounds/maximized/unit，把**同一主窗**暂变紧凑、置顶、跳任务栏，继续当前聊天、可展开/收起并恢复；不是 Spark PiP、系统 tray、通知 overlay 或第二个聊天 store。
- **daemon/原生边界**：`R/remote_spark_voice.rs` 提供 `desktop_card_list/get/set_visible/delete/refresh/set_checklist_item/set_always_on_top`（共同前缀 `desktop_card_`）、持久记录与 `desktop-card://changed`；`E/main.ts:handleDesktopCardChanged` → `passiveDesktopCard.ts` 创建/复用或关闭，透明无框、不抢焦点，`windows.ts` 默认 query **`?openbitfunWindow=desktop-card&cardId=…`**、label **`desktop-card-<id>`**。主窗通过 `set_main_window_transient_geometry`、`flint:window:get-monitor-work-area/set-size/set-position/set-skip-taskbar/set-always-on-top` 等组合完成 toolbar。Electron 有这些 handler，但 `setWindowDecorations` 只更新登记状态，不能当作各平台动态改原生框的证明。
- **权限与差距**：Next `main.tsx` 无角色分流，直接 initialize 主窗 bootstrap；`daemon-sdk/hostBridge.ts:getMainWindowBridge` 已排除卡窗。应在 bootstrap/skin重模块/聊天订阅**之前**选择入口，并交叉校验注入 label/site 与 query；URL 不是授权。[E/windows.ts：allowsIpc](../../apps/electron/src/windows.ts#L1226) 验顶层 sender/role，卡仅可对自身 ID 用 6 个受限命令及特许 show_main_window、打开源会话的事件/少量窗口动作，不能 list 任意卡、读任意配置或调用 `get_cron_job` 一类通用接口。保留限制，为 cron 模板通过受控快照投影所需数据，勿扩大授权。卡刷新 command 数据源有分支，HTTP 源不能仅凭新 fetchedAt 算刷新成功；Windows `desktopPinned` 持久标记 ≠ Electron 已把窗贴在桌面层，未验证不展示成功。
- **验收**：开两卡互不越权/不抢输入焦点，改 checklist/隐藏/删除只更新目标，主窗恢复/重启与跨显示器 DPI 正确，卡渲染不 hydrate 主壳。进入/退出 toolbar（含中途 native 调用失败）恢复 normal bounds/最大化/草稿，临时尺寸不污染下次启动；custom iframe 和导航后的文档无 IPC。普通卡 chart 优先沿用轻 SVG/CSS，非必要不唤醒 ECharts。

### A · 语音输入：已有设置读数，不等于已经能说话

- `O/app/scenes/settings/pages/ai/{MediaVoiceSettingsPage,VoiceInputSettingsSection}` → 设备/模型准备/云端连接/个人术语与快捷键；`flow_chat/components/composer/ChatInputVoiceSlot.tsx` → `flow_chat/features/voiceInput/{recorder,wav,useVoiceDictation,VoiceTrail,VoiceRecordingBar,shortcutGesture}`。麦克风权限与音轨来自**操作者设备**；getUserMedia + MediaRecorder、Web Audio 音量波形，停录后转单声道 **16 kHz PCM16 WAV**。插入与自动提交是不同意图，纠错失败保留原稿；回执有对应草稿/会话才允许替换。
- **快捷键看实现而非旧注释**：默认右 Ctrl，独立修饰键干净释放开始、录音中再按停止；和弦按下切换，repeat/组合键冲突/捕获设置快捷键不误触。旧实现挂 `window` 的键盘事件，不是系统失焦后仍有效的 globalShortcut，不新增 OS 全局监听或常驻麦克风。
- **daemon 实，受环境约束**：`R/remote_spark_voice.rs` 的 `flint_voice_{get_catalog,prepare_model,cancel_download,remove_model,transcribe,test_cloud,correct,vocab_list,vocab_add,vocab_remove,vocab_scan_workspace}`；`R/voice_input_runtime.rs` 实际做下载/校验、local sherpa-onnx、cloud、Gemini，事件 `flint://voice-preparation-progress`。上限 300 s/12 MiB，需核对 base64 膨胀与 IPC 超时（旧 transcribe 120 s）；例如 SenseVoice 模型+词表源码标称 **239,549,735 B**，不含平台 runtime，绝不能计进 renderer 或冷启下载。云模式须显式选择并保护凭据。Electron 通过受信主窗 transport 调 STT；独立卡窗/任意网页不应获得麦克风/STT 权限。麦克风权限要在实际打包应用/OS 上测，不从 daemon 成功推断。
- **Next 部分已做**：`scenes/settings/{EngineSettingsTab.tsx,engineSettings.ts}` 已读 `flint_voice_get_catalog` 并编辑 enabled、default_language、correction_enabled；缺设备/模型/词表操作和真正的录音、波形、转写与 composer。扩原设置，不另创冲突配置键。验拒权/掉设备/静音/超限/取消下载/坏校验/断网/纠错超时，以及 blur/切会话结果不误发、录音取消后音轨释放、减动效只显示静态状态。没有录音成功及转写文本回到正确输入框，不算完成。

<a id="long-tail"></a>

## 漏网清查：菜单之外，还要看动态内容标签

**覆盖面**：同一口径，旧 `app/scenes/**` **689 文件 / 147,378 行**，`tools/**` **418 / 78,157**；是扫描母集，包含上面若干模块，**勿相加算迁移新增量**。旧 `scenes/registry.ts` 只是标签定义，`SceneViewport.tsx` 另分派 `session:/content:/plugin:/spark:/project-resources:`，`ContentResourceView → FlexiblePanel` 才暴露多数长尾。旧 `tools/initializeTools.ts` 只做轻量启动，并非所有工具的菜单表。Next 以 `app/bootstrap.ts` 实际 loader、`shell/sceneRegistry.ts`、`domains/contracts/{primaryScenes,layout,navigation}.ts`、现有 scene 中的挂载点为准：九个主场景，settings/search 为独立层，file/diff 是右侧只读槽。

下表 **缺**＝未见等价挂载，**部分**＝已有可用子集而非重做，**合并**＝可迁行为而不复制旧外形。P0＝数据/权限/退役阻断；P1＝活功能补齐；P2/D＝外形或候选减法，需明确批准。①–⑤ 见施工白名单，⑤ 负责最终产品入口和回归；受限操作保留 legacy 入口直到放行。

| 旧入口 / 真正用户能做什么 | Next 差集、后端锚点 | 决策与可演示验收 |
|---|---|---|
| `FlexiblePanel:html-preview/browser` → `HtmlPreviewPanel` / `base/BrowserPreviewPanel`：工作区 HTML 含相对资源；外部网址轻 iframe 或指纹浏览器实时视图，面板可导航/输入。 | **缺**。文本 preview 不是浏览器；Next 设置中已读指纹内核状态。HTML 走 `html_preview_create/read_resource/release`（`R/infra_ext.rs` 拒绝 peer）、`E/windows.ts` 的 `flint-preview:` 协议；live 经 `fingerprint_browser_open_preview_target/close_preview_target` 与 `cdpScreencastClient`，需要真实内核。 | P0/⑤。打开本地附件 CSS/图、关闭即 release，拒绝路径越界/错误设备，预览绝无主窗 bridge；不把任意页面放进主窗同源 srcdoc。禁止嵌入时如实提示/受控外开，真实 live 模式可结束并回收 target。 |
| `tools/editor/components/{PlanViewer,LatexEditor,ImageViewer}`；`CreatePlanDisplay` 打开 `.plan.md` 的 YAML/todos/正文，Build 关联会话；图像放大，TeX 源/编译预览。 | **缺专用编辑/查看**。Next Monaco、聊天附件和 Super Agent blueprint 都不等于 PlanViewer。计划重用 MEditor+yaml；TeX 有 `compile_workspace_latex`、PDF 批注见 P；图片需 workspace/peer 正确的字节读取。 | P0/①+⑤。编辑 todo 与 YAML/正文共用版本；Build 一次、保存失败不标已构建；坏 YAML 保原文、编译失败显示日志。图像旋转/缩放/错误态以源组件操作为准，不能显示二进制乱码。 |
| `tools/{file-explorer,file-system,workspace}`、`scenes/{file-viewer,workspace-resources,project-resources}`：导航树/压缩路径、搜索索引、拖放上传、watch/重载、大目录、最近工作区与文件/终端资源；参数化 project-resources 汇总路径、默认设置、权限/Skills/Agent/任务。 | **部分**。Next Editor 文件树/标签/手动刷新、workspace SDK、侧栏/搜索已有；通用 CRUD 的存在不等于资源页、watch 租约或拖放可用。旧 `useProjectResources` 聚合主机查询，`WorkspaceManager` 是 AppLayout 调用的组件，FileViewerNav 是导航不是独立编辑器。 | P0/③+⑤。切工作区/设备不串 scope，拖错目标不写盘，watch 只保留有效订阅，大目录分页不漏/重复；从权限/相关目录和任务行可打开正确目标。 |
| `scenes/git/{GitScene,views/GraphView}` + `tools/git`、`tools/editor/components/DiffEditor`、`tools/snapshot_system`、session inspector Changes：工作副本/分支历史与图、编辑/合并差异、按文件/操作/会话接受或拒绝。 | **部分**。Next GitChanges/Branches/Worktrees、Monaco Diff、UnifiedDiffViewer 和回合 Rewind 都已有；**只读 Diff、Git stage、会话 rewind、快照审阅不是同一写操作**。`R/ai_tools.rs` 有 `compute_diff/save_merged_diff_content/accept_file/reject_file/accept_operation/reject_operation/rollback_session`；`R/git.rs` 管 Git。 | P0/⑤。不同 fixture 分别验证 Git 历史导航、合并写盘、拒绝单文件恢复字节、接受操作只推进基线；跨 workspace/并发改动拒绝，未完成不得标绿。不另搬旧主题/旧 Diff 引擎。 |
| `scenes/todos/{TodosScene,automationsApi,components/*}`、`ProjectScheduledJobList`：Cron 日历/编辑/启停、运行记录、事件自动化与 Items 看板。 | **缺专用工作台**。Super Agent DAG 是另一业务。`CronAPI` 的 `list_cron_jobs/create_cron_job/update_cron_job/delete_cron_job`、`notify_cron_host_ready` 与 `flint_automations_{list,create,update,set_enabled,test_event,runs,delete}` 在 `R/flint_native.rs` 等处；配置存在 ≠ 到期真正执行。 | P1/⑤。定时/间隔/一次、时区/跨日、启停、实际触发→单次执行回执、事件试跑与历史、取消/失败无假成功；Items owner/状态/讨论单独验，不用假任务代替。 |
| `scenes/agents/AgentsScene → CreateAgentPage`；`assistant/AssistantScene → profile/ProfileScene`；`my-agent/` 提供身份文档逻辑。 | **部分**。`N/scenes/assistants` 已能建助理工作区、配人格、开聊天；**旧子代理目录/创建**（模型、工具/技能组、作用域、角色）不是同种对象。`CustomAgentAPI` 对 `R/extensions.rs:create_custom_agent/get_custom_agent_detail/update_custom_agent`；外部条目不一定可写。已发现的是本地/外部目录和 Skills 市场，未把“有 Agent 卡片”写成“有远端 Agent 商店/购买 API”。 | P1/①提供编辑器，⑤装配。区分用户级/项目级、只读外部、自定义代理与独立助理，创建后重新读取并在正确工作区对话；补 profile/nursery/chief 的独有行为。可合并入口，不重复造三套个人主页。 |
| `scenes/skills`、`scenes/sparks`、`scenes/extensions`：技能浏览/诊断/分组/试用；MiniApp gallery/detail/自定义草稿、权限差异、内嵌 runner/保活、Pin/PiP、子表面；本地声明式插件/Quick Checklist。 | **部分**。Next Sparks 已有运行网格/日志/源码、包导入、PiP 反馈、Skills 管理/市场安装与 MCP，不能列“市场全缺”。但安装 ≠ 交互式 runner/keepalive/定制发布；`plugin:<id>` 与 Spark 不是一类。`scenes/modules.ts` 的 checklist 默认关闭，`extensions/localPlugins.ts` 还有用户安装与校验路径。 | P1/②+⑤。真运行旧包、切 tab 保活/卸载释放、导入/权限变更与失败恢复、market 安装/卸载回执；本地插件按声明注册/禁用。D 仅合并重复 gallery/旧 miniapps 命名，已有插件与用户数据要有读取/替代路径。 |
| `scenes/terminal`、`scenes/shell/hooks`、`tools/terminal`：交互 PTY 以外还有手动 profile、手动/Agent 终端目录、嵌入 transcript 输出/回放、链接处理。 | **部分**。Next `TerminalScene/terminalInstanceManager` + xterm、多 tab/fit/中断/本机 PTY；`case 'shell'` 本就走 TerminalScene，不该复制第二场景。SSH/Peer 终端按 S/R 单列。 | P1/③+⑤。创建/恢复 profile 和 cwd、流与 history 无重叠、隐藏/重现保留滚动、清理/退出不误杀别的会话。 |
| `scenes/session/{SessionScene,ConductorInspector,items}`、`FlexiblePanel` 的 task-detail/btw-session/thinking-detail/tool-definitions/session-trajectory/session-usage/background-command-output，以及旧 `app/workbench` 的动态 tab/资源守卫。 | **部分**。Next 有流式虚拟聊天、询问/权限、队列、附件、思考、rewind、两槽布局；不等于 Btw 子会话、Items 消息账本/附件关联、轨迹与用量检查器、后台命令日志/停止、跨资源拖动/恢复。 | P0/⑤；V 接②。逐项从原消息进入详情，作用域/滚动还原，长输出不阻塞，停止须有真实回执；拖动/关 dirty tab 按保存/丢弃/取消三路验。**可减法的是重复的 tab 外观，不是未保存数据或任务账本。** |
| 对话长图/摘录、资源导出：`flow_chat/components/modern/{ExportImageButton,exportImageLayout}`、`flow_chat/utils/exportImageCapture.ts`、`flow_chat/selection/`。 | **缺对话长图流程**。Next Home 自带 poster 导出不等价；旧按需 `modern-screenshot ^4.7.0`、可选展开思考，捕获失败重试，导出到观看设备。 | P1/⑤（截图 adapter 仅用户确认时加载）。用长会话/离屏虚拟行测截图不截屏内半段，折叠/展开、分段或降尺度、空白图/取消/磁盘失败、深浅色；不能把导出写回远端工程。 |
| `scenes/{personal-overview,welcome,super-agent}`：个人账本/热力图/海报；无 tab 时轻欢迎；Chief/任务、工件、审批、队列。 | **基本面已有/细节核对**：Next Home 有指标/图/海报，Super Agent 有画布、审批、巡视、派单、工件入口；不要重做整个场景。Welcome 是 shell 空状态，不是 Personal Overview。远端工件预览仍受 HTML/文件/设备能力约束。 | P1/⑤。以真实任务、拒绝/取消与工件可打开为准；验无活动会话时能创建/切换，空态不热启重模块。D 可淘汰打字动画/重复入口，不砍账本或审批。 |
| `scenes/settings/settingsRegistry.ts` 的 application / ai / development / tools / data 共 25 个页 ID；及旧 `app/global-search` 的 provider/可执行操作。 | **部分**。Next 居中 SettingsModal、模型/代理/外观/引擎/快捷键、CommandPalette/会话内容检索已存在；要逐项核对 **归档/存储/备份恢复/诊断/用量、媒体与订阅配额、权限与执行预算、编辑器/终端偏好、外部 Agent/Hook/模块、更新、索引与搜索结果实际可激活** 等，而非照搬旧设置侧栏。 | P0（备份恢复/权限）其余 P1/⑤；远程/语音分别交③④。每项记录旧 key/RPC、适用宿主、写后重读或运行时生效回执，失败保草稿；搜索命中能导航到确切对象。备份要能在独立数据集恢复，不能以“导出成功”替代。 |
| 边缘耦合：`features/{dispatch,channel-sync,prism-suite,turn-checkpoint}`（派到设备、模型/渠道同步、可选皮肤挂件、回合检查点）。 | 不是另四个顶层路由。Next 已有主题/减动效、Rewind、Super Agent 派单，但不证明 detached dispatch、同步回执和旧视觉挂件都等价。 | P1/③+⑤。核对目标可执行范围、离线回执/冲突、实际恢复状态；Prism 角色和可用功能要保，重型背景/常驻动效与本包设计红线冲突的列 D，凭批准而非静默删除。 |

**目录对账**（避免后续评审只搜“Scene”）：scenes 的 agents、assistant、profile、my-agent → 助理行；extensions、skills、sparks → 扩展行；file-viewer、workspace-resources、project-resources → 文件资源行；git、todos、terminal/shell、session、personal-overview/welcome/super-agent、settings 均在上表。tools 的 editor → P/M/G + Plan/TeX/图；file-explorer/file-system/workspace、git/snapshot_system、terminal → 对应行；mermaid-editor、visualize/generative-ui/generative-widget → G/V。共享索引/语言/初始化文件不是用户入口。**退役老前端前**仍要从动态标签/menu/快捷键/工具回执回放逐条点验，尤其是晚到的数据与历史会话；静态可达不证明每个平台可用。

<a id="budget"></a>

## 首屏与冷启动：两个独立的放行条件

**现状不是承诺。** 只读现存 `N/dist/index.html`（入口 `index-CriMHJWW.js`）：入口本体 **241,972 B**；HTML 指定的入口、4 个 modulepreload（runtime/react/base-ui/skin）和 1 个 CSS，追随静态 JS import 去重，共 **882,691 B = 0.842 MiB raw**（不含 HTML 本身；不含落地场景随后触发的动态加载）。这份 dist 含 HTML 在内共 **7,411,904 B = 7.069 MiB**，其中已有 `lazy-monaco` JS **3,855,425 B**、`lazy-xterm` JS **619,138 B**，并不属于 HTML 的静态闭包。**全量安装资源、初始静态闭包、到首个可交互页面的实际请求是三个数**。这是已有产物的尺子，不能证明与今天工作树同版、冷启动时长或引入新模块后的大小。下一次获准构建先冻结同配置 baseline；若另有「所有可选资源加总也 ≤8 MiB」的发行约束，应另批按需资源包，拆文件不会减少安装总重。

| 环节 | 实施约定 | 否决条件 |
|---|---|---|
| 路由与 import 方向 | 延续 `app/bootstrap.ts` 的 loader 表 + `shell/sceneRegistry.ts` 的 `lazy(entry.load)`。主窗、卡窗、聊天 fence、文档 MIME **先判意图再加载**。具名 UI 导出用 `React.lazy(() => import('./X').then(m => ({ default: m.X })))`；每个岛有 Suspense、错误边界、重试和文本回退。页面闭包内再在 adapter 动态 `import()` 引擎；类型走 `import type`。 | 主 barrel/re-export、皮肤注册、store 构造、语法探测、快捷键注册、启动时预取或 eager glob 静态到达重库；未闭合 fence 或每个 token 都触发解析；不可见设置页/未录音时抢占 CPU。 |
| 手动分片不是懒加载 | `N/vite.config.ts` 已有 `lazy-pdf/mermaid/echarts/monaco/xterm/katex/shiki`、逐语言 Shiki、公共 helper 与 React/Base。**尚无 Tiptap 规则，已有 matcher 也不代表已安装/接入**。集成者拆 PDF reader 与 export，worker 用 URL 单独产物；Tiptap 与 ProseMirror、Mermaid 图种/布局、ECharts 与 zrender、GenUI/parser、Figure guest 分可达子图。按实际解析的包 ID（兼容 pnpm 路径、Windows/POSIX 分隔符）匹配；避免一刀切 `vendor` 或把 renderer/export/所有语言硬塞同一 chunk。 | 共享 helper 反向把主入口连到重岛；静态 import 虽名为 lazy 却被 HTML/Vite preload；把 worker、CMap、标准字体、图形运行时、音频模型转成入口 base64，或全量 preload 样式/字体。 |
| CI 静态门 | 授权后产生产物图（Vite manifest/Rollup moduleIds + imports/dynamicImports + CSS/worker/assets），从各入口求静态闭包，列 raw 字节与 gzip/br 旁证（另按 npm resolved version 记录 tarball、unpacked；按 Rollup moduleIds/renderedLength 对共享模块只归因一次），跨 chunk 去重；向 `eslint.config.mjs` 和 `tests/eslint-fences.test.ts` 增补 Tiptap/PM、OpenUI、zrender 等禁静态跨界用例及 SDK/scene 边界。保留 Shiki JS 引擎，不引 Oniguruma/WASM。 | 主入口闭包、默认落地到可交互的 JS+CSS+必需资源实载任一 **>8 MiB 阻断，≥7 MiB 预警**；本轮重引擎对两者预算 **0 B**。不得只量 index.js / gzip 或挪到“第一帧后立即加载”。新增轻注册代码也须列 Δ（目标以移出等量入口代码抵消；当前快照不能当宽松额度）；默认路径不做额外 RPC、worker、解析或媒体权限请求。 |
| CI 真机门 | 同机器/Electron/daemon/配置/数据、相同主窗及默认会话，冷缓存交错测改前/后（建议 ≥30 对；另列暖启），记录主进程启动→首绘、首个可输入/导航回执、daemon 可用、长任务与 RSS 的 p50/p95；看首屏及空闲窗 network/resource timing 和 worker 列表。分别首开八功能，记录耗时、峰值、再次打开的缓存和关闭后的回收。 | 与复测的 baseline 比，不因为低于 8 MiB 就放行。首屏不得出现重库请求、未用事件订阅/轮询；首绘和可交互 p50/p95 不得有可复现回退；若波动遮住差异则扩样/标待验，不把噪声当“0 退化”证明。测主窗、角色受限的独立窗，不拿浏览器 dev/HMR 数据代替。 |

**资源生命周期**：文档路径/工作区/设备/会话切换递增请求代次并取消旧请求；PDF render task、worker/document、Tiptap Editor、ECharts 实例、Observer、timer、object URL、frame message port、音轨/AudioContext、PTY 与 daemon 事件都有对称释放。缓存有容量和按宿主分区；不把大字节塞 Zustand/会话 JSON。离线应可用的运行时不能把 CDN 当必需依赖；可选模型/图集显示下载量、进度及失败，不静默回落到网络。

<a id="lanes"></a>

## 批准后可派单：4 路实现 + 1 路集成（共五路）

**互斥规则：白名单是未来提案，不是本次写权限。** 以下路径相对 `N/`；`{...}` 为穷举，不是对父目录的授权。每条实现车道只新建自己命名的子树（含本车道 fixture/test），不改已有公共 barrel、现有页面、默认路由、依赖清单或锁文件；不在 `ui/` 复制控件，不从相邻 scene 取实现。单测用注入的宿主端口，不让假端口混入 production。每路提供具名入口、loader 形状、所需依赖/资产、类型及 E2E 用例清单，交给 ⑤ 一次接线。并行工期不包含未获批的 Rust/Electron 修改。

| 路 | 独占写入集合与产物 | npm 申请（只由 ⑤ 安装） | 契约/验收门 |
|---|---|---|---|
| ① 文档与编辑（P/M） | `src/scenes/document-tools/**`、`src/domains/document-tools/**`、`src/daemon-sdk/domains/document-tools/**`。交付 PdfReader/Review、AnnotatedExport、RichMarkdownEditor、Plan 编辑/Build 与只读预览的分流；领域端口与持久化分离。 | PDF 两包、M 的 Tiptap/转换依赖按 P/M 小节精确清单；Monaco、react-markdown、remark-gfm 已有不再装。PDF 导出和编辑器互不预载。 | 以 workspaceId + 执行面 + 文档版本绑定读写，校验 lost ACK/CAS 和限制内分块；按 P/M 清单对照金样、脏草稿、切页、导出与 round-trip。 |
| ② 图形与生成内容（G/V） | `src/scenes/visual-tools/**`、`src/domains/visual-tools/**`、`src/daemon-sdk/domains/visual-tools/**`；Mermaid renderer、声明式图/卡、GenUI schema、隔离的 Figure/Widget 页各自 loader。聊天、编辑器不横向 import 本 scene；由 ⑤ 注入渲染器。 | `mermaid`、`dompurify`、`echarts`；如保留 OpenUI 原语法，显式引入 `@openuidev/lang-core`、`@openuidev/react-lang` 并过 React 19 兼容门。`zod`（旧核 `zod/v4`）用于绑定/状态 schema；若还原数学组件则动态 `katex`，不要整表加载 Lucide 动态图标。 | 只读与可执行文档分信任级别；组件 action、资源/快照绑定带 scope；金样、离线打开、断流、非法消息及样式/方向键负例过 G/V 门。 |
| ③ 远程宿主（S/R） | `src/scenes/remote-workspaces/**`、`src/domains/remote-workspaces/**`、`src/daemon-sdk/domains/remote-workspaces/**`。连接配置、验证/认证、端口、远程目录/PTY、配对/撤销、设备面路由。向现有工作区/侧栏/终端交付 typed actions；外部监听仅活跃面启用。 | **无新增重包**，复用既有 xterm loader；不引 js SSH、WebSocket 客户端库或在 renderer 重做 relay/QR 协议。 | 区分 SSH connectionId、workspaceId、peer deviceId/controller；已认证 ≠ 有目录/终端权限。SSH/Web Relay 真机双端，错身份/断网/重连/过期/撤销，断言本机零误写、无静默回落。 |
| ④ 桌面表面与语音（D/A） | `src/scenes/desktop-surfaces/**`、`src/domains/desktop-surfaces/**`、`src/daemon-sdk/domains/desktop-surfaces/**`。小窗入口与 composer/设置插件分包；各窗 role 不共享全能 host。 | **基础无新增**；Web Audio/媒体 API，内置 card chart 用轻 SVG；需 ② 的复杂图由壳注入，不再装第二份 ECharts/录音 SDK。 | 卡窗只可操作自身，toolbar 恢复主窗/草稿/焦点；真实麦克风、拒权、取消、无声、转写失败、切会话不误投递，关窗后无轨道、计时器、越权 IPC。 |
| ⑤ 壳/注册/预算/漏网验收（唯一集成者） | 独占未来对 `src/app/**`、`src/shell/**`、`src/main.tsx`、`src/domains/contracts/**`、`src/domains/stores/**`、`src/daemon-sdk/{index.ts,types/common.ts}`、`src/ui/markdown/{MarkdownRenderer.tsx,MarkdownRenderer.test.tsx}` 的必要接线；已有 scene 只在 `src/scenes/{editor,chat,terminal,settings,search,git,sparks,assistants,home}/**` 接入口。漏网填空独占 `src/scenes/parity-extras/**`、`src/domains/parity-extras/**`、`src/daemon-sdk/domains/parity-extras/**`。预算/验收独占 `tests/{electron,parity}/**`、`tests/eslint-fences.test.ts`、`eslint.config.mjs`、`vite.config.ts`。 | **唯一** manifest/锁文件所有者。开工前单独批准 `N/package.json` 及受包管理器管理的实际锁文件；先合并去重清单、核对 React 19 peers/许可证/安全补丁，禁止四路各自安装/改锁。对话导出申请 `modern-screenshot`，计划元数据 `yaml` 与①去重；不开功能不装包。 | 先冻结端口和 selector，再只接 manifest/loader、主/右槽和设置入口；再逐条完成漏网队列表的用户路径。收取 ①–④ 的测试与错误矩阵，执行预算/真宿主/可访问性闸门；拒绝“目录已建 = 已挂载”。 |

**接线样例**：⑤ 在 `ui/markdown/MarkdownRenderer` 只增加可选的 fence 渲染回调（默认仍是 CodeBlock），在 App/Shell 组合处注入 ② 的懒 loader；`ui/` 不 import 业务、`chat` 不 import `visual-tools`。PDF、远端工具与卡窗同理。领域 DTO/变更走 domains 层，只有 SDK 用 `hostBridge` 与 `flint:transport:invoke` / 事件；不直接从页面读 `window.__FLINT_DESKTOP_HOST__`。将新增 scene 名列入 lint 的水平隔离表；依赖树/源码中发现 Radix 或 React 18 双实例即退回。新建子树内的验证随功能归属，⑤ 的全局验收不去改各路局部测试。

**里程碑与回退**
1. **M0 定约**：⑤ 先约定 `DocumentRef = {surface, workspaceId, path, revision?}`、`SurfaceRef`（控制面 local/peer、执行位置 local/SSH 为两轴；peer 上也可有 SSH 工作区，不压成一个 remote 布尔）、`WindowIntent`、`VoiceTarget`、visual action/ref 的校验与取消规则（以上为拟议 DTO，不是仓内现成导出）。registry 只保存轻 loader 和 capability predicate；沿用 `PrimarySceneProps`、`ContentRef`、域事件，不强迫八项全变顶层 scene。**右槽只读**，编辑/替换/签入走主槽，设置走居中 ModalShell。锁文件先由单人生成一次；未授权时仅做契约设计。
2. **M1 纯核并行**：每路带最小成功/失败/取消 fixture；宿主实未支持则返回 typed unsupported 并禁用操作。模拟数据只证 UI 与协议编解码，不计端到端完成度。所有读重试都限于幂等请求；保存、转发、配对、转写、创建会话/卡片不因超时自动重放。
3. **M2 组装与灰度**：按功能/角色开关分批接入（先只读再写入，先本机再异机）；按旧数据文件/草稿/会话回放复测，禁止不可逆迁移。发现后端缺口由 ⑤ 登记“命令+请求/回执+错误+宿主”与负责人，**另行授权**后排串行 R/E 修复单，不让 UI 车道碰共享 Rust/主进程文件。
4. **M3 切换条件**：八项与下表所有保留项逐行标记“用户入口→真实结果→失败恢复→撤销/重启后的数据”；未达成维持 `--ui-legacy` / `--ui-next` 双轨，不为达数字自动删功能。D 项须有用户拍板和替代/保留旧入口方案；被产品明确豁免与“100% 通过”分开统计。

**设计/验收公共合同**（以 [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md)、[AGENTS.md](../AGENTS.md) 和 `src/ui/{index.ts,primitives/index.ts}` 的真实具名导出为准）：`@base-ui/react` + 源码入仓的 shadcn 组合、Tailwind v4、Lucide。禁 Radix（含聚合包/间接模板）、旧 React 18 UI、Tauri API、SCSS、散装焦点陷阱或另起一套 Portal/Toast。危险操作 AlertDialog，命令 Menu，值 Select，长列表 Table/ScrollArea；每个 icon 按钮有名、稳定 `data-slot`，模态关后还焦，Esc 只退顶层、IME 不误提交。皮肤用现有 21 个角色；Paper/Obsidian/Prism × 浅深（未注册的标待验）、200%/窄窗、纯键盘、双入口 reduced-motion、文字 4.5:1/必要边界 3:1 均要验。开关思考不移正文基线；图和波形有文字/状态替代；标题栏动作 no-drag。缺原语提案给单一底座所有者，不能在赛道内复制。

<a id="counting"></a>

## 附录 · 计数边界（可复算）

按 `O/` 下列专属集合取并集；`dir/**` 递归，文件名前缀通配匹配同名前缀生产/样式/测试文件。计 `.ts/.tsx/.js/.jsx/.mjs/.cjs/.css/.scss/.json/.html/.svg` 的物理行（UTF-8，含注释/空行；末行无换行仍算一行），不含 Markdown、二进制、node_modules。矩阵为 **文件/行（其中测试文件/行）**；KiB 为同一集合磁盘源文件字节/1024，**不是**压缩后的 npm/运行时包重。测试识别为路径含 `.test.`、`.test-support.`、`.spec.` 或 `/__tests__/`。共用宿主、Rust、Electron、翻译和通用工具不摊入单一模块；下节另列跨域入口，故不是「改动这几行即可交付」或全仓依赖闭包。

| ID | 专属边界（相对 O） |
|---|---|
| P | `tools/editor/pdf-review/**`、`tools/editor/components/PdfViewer*`、`infrastructure/file-export/savePdfFile*` |
| M | `tools/editor/meditor/**`、`tools/editor/components/MarkdownEditor*`；PlanViewer/个人设定页是调用者，不重复计 |
| G | `tools/mermaid-editor/**`、`tools/editor/languages/mermaid.language.ts`、`infrastructure/markdown/[Mm]ermaid*`、`infrastructure/appearance/adapters/MermaidAppearanceAdapter.ts`、`shared/context-system/core/types/MermaidDiagramContextImpl.tsx` |
| V | `tools/{visualize,generative-ui,generative-widget}/**`，分别 **50/8,761、75/7,348、7/875** |
| S | `features/ssh-remote/**`、`shared/utils/sshConnectionIdentity.ts`、`app/components/NavPanel/sections/workspaces/remoteWorkspaceBadge*` |
| R | `infrastructure/{peer-device,remote-connect}/**`、`app/components/NavPanel/sections/devices/**`、`app/scenes/settings/pages/application/RemoteDevicesSettingsPage*`、`infrastructure/api/{service-api/RemoteConnectAPI*,adapters/peer-device-adapter*}`、`tools/terminal/services/PeerTerminalReplay*` |
| D | `app/components/DesktopCard/**`、`flow_chat/components/toolbar-mode/**`、`infrastructure/desktop-cards/**`、`infrastructure/api/service-api/DesktopCardAPI*`、`app/scenes/settings/pages/application/DesktopCardsSettingsSection*`、`flow_chat/tool-cards/builtinDesktopCardModel*` |
| A | `flow_chat/features/voiceInput/**`、`app/scenes/settings/pages/ai/VoiceInputSettingsSection*`、`infrastructure/api/service-api/VoiceInputAPI*`、`flow_chat/components/composer/ChatInputVoiceSlot*` |
