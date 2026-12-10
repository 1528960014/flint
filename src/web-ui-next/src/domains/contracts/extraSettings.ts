/** Pure destination metadata, shared by Settings and the global palette. */
export const surfaceSettings = [
  ['remote', 'SSH 工作区', '远程文件、转发与终端'],
  ['devices', '设备与手机', 'Peer 目录与扫码配对'],
  ['voice', '媒体与语音', '麦克风、快捷听写、本地与云端模型'],
  ['cards', '桌面卡片', '卡片可见性与置顶'],
  ['application.network', '网络代理', 'HTTP / SOCKS5 代理和凭据'],
  ['ai.session', '会话与侧问', '会话行为与 Btw 默认模型'],
  ['ai.memory', '记忆', '生成与使用记忆'],
  ['ai.execution', '执行预算', '最大轮次与 Token 预算'],
  ['ai.permissions', '权限策略', '工具审批与完全访问策略'],
  ['development.editor', '编辑器', '字号、换行与缩进'],
  ['development.terminal', '终端', '字体、光标与回滚缓冲'],
  ['development.workspace', '工作区文件', '工作区编码与行尾配置'],
  ['tools.mcp', 'MCP 服务', '已配置的服务与连接状态'],
  ['tools.web-search', '网页搜索', '搜索供应商'],
  ['tools.external-agents', '外部 Agent', 'ACP 客户端与认证'],
  ['tools.automation', 'Hook 与自动化', '用户与受信项目的 Hook 策略'],
  ['tools.modules', '本机插件', '安装、启用和使用声明式面板'],
  ['data.usage', '用量与配额', 'Token 用量及订阅配额'],
  ['data.storage', '快照存储', '按工作区检查磁盘用量'],
  ['data.backup', '备份与恢复', '导出、恢复和校验配置'],
  ['data.archived', '会话归档', '当前工作区已归档的会话与恢复'],
  ['data.diagnostics', '诊断与日志', '日志等级、导出诊断包'],
] as const;

/** Old page IDs whose Next destination has an existing stable ID. Other IDs are
 * the destination itself. Search and deep links use this same correspondence. */
export const legacySettings = {
  'application.general': 'general', 'application.appearance': 'appearance',
  'application.input': 'shortcuts', 'application.remote': 'remote',
  'ai.models': 'models', 'ai.media': 'voice', 'tools.desktop-control': 'acp',
} as const;
export const destinationFor = (id: string) =>
  Object.hasOwn(legacySettings, id) ? legacySettings[id as keyof typeof legacySettings] : id;
