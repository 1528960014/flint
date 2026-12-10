# 车道⑤切流门禁

**保留双轨。** 本目录的 Vitest 是适配器/场景合同；生产启动和跨窗口/磁盘回执在 `../electron/`。目录数、注册的 RPC、配置写入完成和实际服务生效是四件不同的事。

## 可重复验证

在本包运行 `pnpm run type-check`、`pnpm run lint`、`pnpm exec vitest run` 和 `pnpm run build`。若全量并发发生超时，记录原失败，并用 `pnpm exec vitest run --maxWorkers=3` 复验；不跳过文件或改断言。生产门使用已构建的 main、preload、renderer 和 daemon、一次性产品目录与工作区：

- `node tests/electron/parity-boot.mjs`：默认轨道启动到 Home 的真实脚本及样式。设好 `FLINT_CHUNK_AUDIT` 再构建；把启动 JSON 与审计文件交给 `node tests/parity/measure-dist.mjs <chunk-audit.json> <boot.json>`，与 HTML 静态闭包和整个 dist 分账。
- `node tests/electron/parity-flows.mjs`：两个临时 home 的备份导入/导出；权限取消/确认；原生卡窗隔离；工作区 Items、停用的 Cron/Webhook；Markdown 保存/冲突；HTML 能力协商。另用独立 home 对照同一 Monaco 实例的字号和同一 PTY 的窗口行列数。聊天 home 用 **已持久化的测试回合** 验搜索滚动、Mermaid 解码、检查器、轨迹、还焦和 PNG。不是模型回答、麦克风或已安装应用的证据。任一必要的宿主回执缺失都保留失败退出。
- `pnpm run test:electron`：原生窗口、实际终端、编辑器和离开草稿守卫。`test:electron:polish` 用 fixture preload 验 HWND、焦点、IME、动效和对比度，不是 daemon 业务证据。Chromium fixture 画廊可设 `FLINT_POLISH_OUTPUT_DIR` 输出到临时目录，避免覆盖基线。
- 仅有 `flint-preview:`、token 或 CSS 源码 **不算** 隔离证明。须有本次创建回执的能力位、正确宿主、静态资源加载以及子帧没有桌面桥。拒绝时不挂载 iframe。不得为测试允许脚本或降低 CSP。

## Settings 功能核对

`lane5.test.ts` 对照旧 registry 的 **25 个 ID**，验证命令目录选择的具体 tab。下表说明职责与差集，不把页签映射当作逐功能完成。配置表单保存须回读；“运行态待验”不是已生效。

| 旧页面 | 当前入口/用户操作 | 尚不能据此声称 |
|---|---|---|
| application.general | 常规：语言、启动/关闭、Enter、更新检查、侧栏 | 所有启动偏好均驱动冷启动 |
| application.appearance | 外观页预览/保存；侧栏与卡片有独立入口 | 每个旧外观项及多显示器卡片均等价 |
| application.input | 快捷键；Enter 在常规页 | 文本选择、全部发送策略或快捷键可重绑 |
| application.network | 网络代理及凭据配置 | 各协议实际代理请求成功 |
| application.remote | SSH 工作区，另有设备与手机页 | SSH、PTY、隧道、Peer、扫码互相证明可用 |
| ai.models | 模型与供应商 | 外部账号实调成功 |
| ai.media | 媒体与语音：听写与运行时状态 | 图像服务、默认媒体模型、全双工通话已迁完 |
| ai.session | 会话权限控件偏好、Btw 模型选择 | 所有模型池、真实 Btw 回答与结算 |
| ai.memory | 生成/使用记忆、独立记忆场景 | 旧页的每项维护操作 |
| ai.execution | 回合/Token 预算 | 已运行任务即时采用新预算、Chief 全部配置 |
| ai.permissions | 询问/模型审批/完全访问，区别旧直接放行，确认后回读 | 全局规则编辑器、决策模型凭据、权限引擎实测 |
| development.editor | 字号、缩进、换行，Monaco 有变更订阅 | 旧编辑器所有选项均在真实实例生效 |
| development.terminal | 字体、光标、回滚，xterm 有变更订阅 | 重连/活 PTY 全部生效 |
| development.workspace | 编码、行尾等共享配置 | 搜索、Git、worktree 的所有旧设置或转码写盘 |
| tools.mcp | MCP 服务目录与状态 | 配置、启动、握手和调用都成功 |
| tools.web-search | 搜索供应商偏好 | 密钥、连通性和真实搜索 |
| tools.desktop-control | 引擎与工具（Slipwing 等） | 注册/控制外部设备已验 |
| tools.external-agents | 外部 ACP 客户端状态 | 账号、SSH、JSON 导入与实际认证 |
| tools.automation | Hook 策略；工作区工具管理自动化 | 所有快捷动作、定时触发或 Webhook 投递 |
| tools.modules | 声明式插件面板及兼容旧 checklist 表单 | 所有外部插件执行与升级均兼容 |
| data.usage | 用量与账号配额查询 | 有凭据的真实配额/计费正确 |
| data.storage | 快照占用统计 | 清理或保留策略生效 |
| data.backup | 导出、确认恢复、配置回读 | 全部外部格式导入 |
| data.archived | 当前本机工作区的归档与恢复 | 异机/同根目录的归档自动迁移 |
| data.diagnostics | 日志偏好、诊断包生成回执 | 导出的每项内容和运行时日志等级已验 |

## 仍需独立证明

公共编辑器/文件预览不能根据 SSH 注册或连接 ID 推断通用文件服务安全；在有双主机同名路径的确证前，引导到连接专用的 SSH 文件浏览器。Peer 激活意图、执行面或工作区改变后，旧的本机读写不得继续。后台活动账本没有进程退出证明。安装版、两设备与手机、真实音频/模型、并发文件写入和同机冷启动 A/B 均须单列。文本保存的写前/写后核对不是原子 CAS。
