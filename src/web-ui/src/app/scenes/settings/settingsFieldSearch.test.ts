// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInstance } from 'i18next';
import { beforeAll, expect, it } from 'vitest';
import { buildSettingsSearchIndex, findSettingsResults, type SettingsSearchRow } from './SettingsNav';
import { SETTINGS_PAGE_MANIFESTS } from './settingsRegistry';
import { resolveSettingsDestination } from './settingsDestination';

let rows: SettingsSearchRow[];
beforeAll(async () => {
  const i18n = createInstance();
  const namespaces = new Set(['settings']);
  for (const page of SETTINGS_PAGE_MANIFESTS) {
    for (const entry of [page, ...page.sections ?? [], ...page.views ?? []]) {
      entry.searchPhrases.forEach(phrase => namespaces.add(phrase.namespace));
    }
  }
  const resources = Object.fromEntries([...namespaces].map(ns => [ns,
    JSON.parse(readFileSync(resolve(__dirname, `../../../locales/zh-CN/${ns}.json`), 'utf8')),
  ]));
  await i18n.init({ lng: 'zh-CN', fallbackLng: false, resources: { 'zh-CN': resources } });
  rows = buildSettingsSearchIndex(i18n.getFixedT('zh-CN', 'settings'), i18n);
});

// One expected first destination per term from the discovery audit, not just a hit count.
const targets: Record<string, string> = {
  'tools.desktop-control:weixin': '微信 扫码 微信连接 微信推送',
  'tools.desktop-control:remote-devices': '远程设备 端口转发',
  'application.general': '语言 托盘 开机自启',
  'application.general:updates': '自动更新',
  'application.general:proxy': '代理',
  'application.general:proxy-auth': '代理认证',
  'application.appearance': '主题 字号 字体大小 皮肤',
  'application.appearance:chat-width': '对话内容宽度 聊天宽度',
  'application.appearance:desktop-cards': '桌面卡片',
  'application.input:shortcuts': '快捷键',
  'ai.session:voice-input': '麦克风 语音输入',
  'ai.session:image-generation': '图像生成 生图',
  'ai.session': '会话',
  'ai.session:compaction': '上下文压缩 自动压缩上下文 压缩 compaction 上下文',
  'ai.memory': '记忆',
  'ai.memory:vector': '向量 向量维度',
  'ai.execution:execution-budget': '执行预算 最大推理轮次 轮次',
  'ai.execution:subagents': '子代理 子代理并发',
  'ai.execution:chief': '巡检',
  'ai.execution:permissions': '权限 自动审批模型 审批超时 全局规则 安全',
  'ai.execution:automation': '定时任务 计划任务 自动化',
  'ai.execution:quick-actions': '快捷动作',
  'ai.execution:hooks': 'Hooks',
  'ai.models': '默认模型 模型池 智能路由 图像理解',
  'ai.models:stream-timeouts': '首字节超时 首包超时 TTFT 超时',
  'development.workspace:editor': '代码缩略图 缩略图 自动换行',
  'development.workspace:terminal': '终端 Shell',
  'tools.mcp:mcp': 'MCP',
  'tools.mcp:web-search': '搜索引擎 网页搜索 Tavily',
  'tools.external-agents:json': 'JSON',
  'tools.desktop-control:desktop-control': '浏览器 电脑控制 Edge',
  'data.storage:storage': '存储 清理',
  'data.storage:backup': '备份 重置所有设置 立即校验',
  'data.storage:external-import': '导入 外部导入',
  'data.storage:archived': '归档 撤销归档',
  'data.diagnostics:diagnostics': '日志 报文追踪',
  'data.diagnostics:usage': '调用统计 统计 用量',
};

it.each(Object.entries(targets).flatMap(([target, queries]) => queries.split(' ').map(q => [q, target])))('%s → %s', (q, target) => {
  const [pageId, id] = target.split(':');
  const first = findSettingsResults(rows, q)[0]?.destination;
  expect(first?.pageId).toBe(pageId);
  if (id) expect(first.sectionId ?? first.viewId).toBe(id);
  expect(resolveSettingsDestination(first)).toEqual(first);
});
it('does not advertise a missing voice call control or match edge inside knowledge', () => {
  for (const q of ['通话', '语音通话']) expect(findSettingsResults(rows, q)).toEqual([]);
  expect(findSettingsResults(rows, 'Edge').map(r => r.destination.pageId)).not.toContain('ai.memory');
});
