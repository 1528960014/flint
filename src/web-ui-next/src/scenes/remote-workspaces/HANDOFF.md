# 车道③ → 车道⑤：远程工作区

这是可接线的功能岛，不是公共入口或真机验收报告。冷启动只导入 `@/scenes/remote-workspaces/loaders`；`index.ts` 是完整组件 barrel，不适合静态注册表。

| loader key | 具名组件 | 入口/约束 |
| --- | --- | --- |
| `workspaceManager` | `RemoteWorkspacesScene`（含 `ConnectionsPanel`） | 传活动 `surface`、`epoch`、`isActive`。设备与 SSH 是两个页签，不将 Peer 上的路径交给控制端。 |
| `sshConnection` / `sshAuth` | `SshConnectionDialog` / `SshAuthPromptDialog` | 受控弹窗、作用域和 typed actions；仅宿主真正支持交互认证时传 `interactiveAuth`。保存方法元数据与发送一次性凭据是两条路径。 |
| `files` | `RemoteFileBrowser` | 传连接、工作区、远端根、能力位和激活标识 `scopeKey`。Peer 必须有自己的 adapter。本机 picker 只选传输的**本机端点**。 |
| `ports` | `PortForwardDialog` | 监听探测、转发登记、隧道是不同事实。默认仅查看记录。即使宿主声明 live，也要检查具体绑定回执，不提供“已可访问”链接。 |
| `terminal` | `RemoteTerminalView` | 将现有 `scenes/terminal/adapters/xtermLazy` 作为 `xterm` 注入；不创建本地 shell。未传 renderer 或未验证 PTY 时禁用。 |
| `devices` | `RemoteDevicesPanel` | 设备目录可以只读展开；打开/已读等动作针对已激活 Peer 和已匹配的实时会话。没有适配器时不要模拟成功。 |
| `pairing` | `QrPairingModal` | `open` / `onOpenChange`。只展示宿主提供且验证过的线路材料，不从公网制码。 |

每个 loader 均返回 `Promise<{ default: Component }>`，可直接传 `React.lazy`。导入模块不发业务 RPC。

## 身份、持有期和写入边界

- **SSH 交接**：`remote_read_dir` → `remote_open_workspace` → 回读 `remote_get_workspace_info` 是打开远端目录，不等于向主工作台注册。只有 `open_remote_workspace` 的返回值与连接及路径匹配后才调用 `onWorkspaceOpened(intent)`。使用回执中的 **注册工作区 ID**；不要用远端活动指针 ID 或目录字符串代替它。应用结果前检查 `signal` 和 `assertCurrent()`，尤其是在 await 之后。新场景需要自己的有效作用域，不要长期保存旧面板的 lease。
- **文件和 PTY 分别验证**：读目录证明这条 SSH 文件 RPC 可用，不保证公共编辑器的文件服务可写，也不保证 core SSH manager 有 PTY。显式 PTY 验证/启动使用新的 session ID、**顶层** `connectionId`、`workspaceId` 和远端 cwd。不要同时设置 `hostWorkspaceTarget`（那是宿主本机终端）；不重试无 connectionId 的调用。默认转发仍按当前 standalone 的 registry-only 实现处理。
- **控制面不等于执行面**：`SurfaceRef.control` 为 local / peer，`execution` 为 local / ssh，包括“Peer 上的 SSH”。A → B → A 也是新代次。Peer 管理器的 `start()` 返回需要释放的 lease；设备面板自管生命周期。工作台若在离开设备管理页后继续消费 Peer，会话所有者也须在导航前持有**同一个**管理器并在离开该面时释放。不要为了首屏 SSH 或展开后台目录而主动 attach。
- **会话交接**：向 `devicePanelProps.sessionActions` 注入按当前目标协商好的操作，检查目标设备、工作区、会话、代次和取消信号。不能调用本机的会话 store 代替 Peer。对已协商支持工作区 ID、已有记录逐字段合并的宿主，可用 `createPeerMarkReadAction(evidence, rpc)` 生成 `markRead`；不明版本传空。该适配器只向这台设备读元数据、只清 `unreadCompletion` / `needsUserAttention`，并回读同一会话。传导航回调或收到一个空写回执均不是已读证明。Standalone 的 `HostInvoke` 能答 ping / attach / detach，不代表支持历史目录或元数据写入。`live:false`、不匹配的来源和订阅 ID 都不能解锁实时操作。
- **配对和撤销**：展示倒计时取本地展示上限与宿主截止时间中更早者，到期隐藏而不擅自停止共享线路。有客户端不代表就是本次扫码的手机。移除设备得到的 `directory-removed` 只说明目录读回已移除；停用配对线路也不等于单独撤回一个已复制的邀请。

## 验证与切流

从仓库根目录执行：

```sh
pnpm --dir src/web-ui-next exec vitest run src/scenes/remote-workspaces src/domains/remote-workspaces src/daemon-sdk/domains/remote-workspaces
pnpm --dir src/web-ui-next run type-check
```

这些测试使用 fixture / 模拟 Electron 桥。切流前仍需验证：本机与异机同名目录但内容不同、SSH 传输中断和取消、真 PTY 输入/resize/退出；若有真实隧道宿主，用远端标识验证可达并验证停止后不可达；两台设备和手机完成邀请、拒绝、过期和撤销后的拒绝；Electron 中 Paper / Obsidian / Prism 的键盘焦点、窄窗、缩放和减动效。不要因 fixture 通过就解除公共壳保护。
