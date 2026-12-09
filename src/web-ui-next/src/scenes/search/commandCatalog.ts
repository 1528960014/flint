import type { SessionMetadata } from '@/daemon-sdk/types/session';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import type { SceneId, SettingsTabId } from '@/domains/contracts/navigation';

export type PaletteItemCategory = 'session' | 'workspace' | 'scene' | 'settings' | 'command';

export type PaletteAction =
  | { kind: 'select-session'; sessionId: string }
  | { kind: 'switch-workspace'; workspaceId: string }
  | { kind: 'switch-scene'; scene: SceneId }
  | { kind: 'open-settings'; tab: SettingsTabId }
  | { kind: 'new-session' }
  | { kind: 'toggle-sidebar' }
  | { kind: 'toggle-skin-mode' }
  | { kind: 'close-preview' };

export interface PaletteCommandItem {
  id: string;
  category: PaletteItemCategory;
  title: string;
  subtitle?: string;
  keywords: string[];
  shortcut?: string;
  pinned?: boolean;
  action: PaletteAction;
}

export interface BuildPaletteCatalogInput {
  sessions: readonly SessionMetadata[];
  workspaces: readonly WorkspaceInfo[];
  activeSessionId: string | null;
  activeWorkspaceId: string | null;
  secondaryVisible: boolean;
  resolvedMode: 'light' | 'dark';
}

const SCENE_DESTINATIONS: ReadonlyArray<{
  scene: SceneId;
  title: string;
  subtitle: string;
  keywords: string[];
}> = [
  {
    scene: 'chat',
    title: '场景 · 对话 (Chat)',
    subtitle: '返回 AI 对话工作区',
    keywords: ['scene', 'chat', '对话', '聊天'],
  },
  {
    scene: 'editor',
    title: '场景 · 代码编辑器 (Monaco)',
    subtitle: '浏览工作区文件树、编辑代码与对比 Diff',
    keywords: ['scene', 'editor', 'monaco', 'code', 'file', '编辑器', '代码', '文件'],
  },
  {
    scene: 'git',
    title: '场景 · Git 与 Worktree',
    subtitle: '暂存变更、提交代码、切换分支与管理 Worktree',
    keywords: ['scene', 'git', 'worktree', 'branch', 'commit', 'diff', '分支', '暂存'],
  },
  {
    scene: 'terminal',
    title: '场景 · 交互式终端 (xterm)',
    subtitle: '多标签 PTY 终端与 WebGL/DOM 自适应渲染',
    keywords: ['scene', 'terminal', 'shell', 'pty', 'xterm', '终端', '命令行'],
  },
  {
    scene: 'super-agent',
    title: '场景 · Super Agent 工作台',
    subtitle: '任务编排 DAG、待审批队列与主动巡检告警',
    keywords: ['scene', 'super-agent', 'orchestration', 'chief', 'approval', 'dag', '编排', '审批'],
  },
  {
    scene: 'sparks',
    title: '场景 · Sparks 与扩展能力',
    subtitle: 'Spark 迷你应用、Skills 与 MCP/助手管理',
    keywords: ['scene', 'sparks', 'skills', 'mcp', 'miniapp', '技能', '扩展'],
  },
];

const SETTINGS_DESTINATIONS: ReadonlyArray<{
  tab: SettingsTabId;
  title: string;
  subtitle: string;
  keywords: string[];
}> = [
  {
    tab: 'appearance',
    title: '设置 · 外观与皮肤',
    subtitle: '21-Role 皮肤切换、JSON 导入与中文字体锁重',
    keywords: ['settings', 'appearance', 'skin', 'theme', 'font', '外观', '皮肤', '主题', '字体'],
  },
  {
    tab: 'general',
    title: '设置 · 通用与语言',
    subtitle: '语言 i18n、Enter 发送偏好与侧栏设置',
    keywords: ['settings', 'general', 'language', 'i18n', 'locale', '通用', '语言'],
  },
  {
    tab: 'models',
    title: '设置 · 模型与供应商',
    subtitle: '默认对话模型、供应商 API 与 ACP 账号',
    keywords: ['settings', 'models', 'provider', 'ai', 'acp', '模型', '供应商'],
  },
  {
    tab: 'shortcuts',
    title: '设置 · 快捷键',
    subtitle: '查看全部桌面端全局快捷键',
    keywords: ['settings', 'shortcuts', 'keybindings', 'hotkey', '快捷键'],
  },
  {
    tab: 'about',
    title: '设置 · 关于与双轨状态',
    subtitle: '查看 web-ui-next 轨道与运行时信息',
    keywords: ['settings', 'about', 'track', 'version', '关于', '双轨'],
  },
];

export function buildPaletteCatalog(input: BuildPaletteCatalogInput): PaletteCommandItem[] {
  const items: PaletteCommandItem[] = [];

  for (const session of input.sessions) {
    if (session.archived) continue;
    items.push({
      id: `session:${session.sessionId}`,
      category: 'session',
      title: session.title || '未命名会话',
      subtitle:
        session.sessionId === input.activeSessionId
          ? '当前会话'
          : (session.workspacePath ?? session.sessionId),
      keywords: ['session', 'chat', '会话', session.title, session.sessionId, session.workspacePath ?? ''],
      pinned: Boolean(session.pinned),
      action: { kind: 'select-session', sessionId: session.sessionId },
    });
  }

  for (const ws of input.workspaces) {
    items.push({
      id: `workspace:${ws.id}`,
      category: 'workspace',
      title: ws.name,
      subtitle:
        ws.id === input.activeWorkspaceId ? `当前工作区 · ${ws.rootPath}` : ws.rootPath,
      keywords: ['workspace', 'project', 'assistant', '工作区', ws.name, ws.rootPath],
      action: { kind: 'switch-workspace', workspaceId: ws.id },
    });
  }

  for (const dest of SCENE_DESTINATIONS) {
    items.push({
      id: `scene:${dest.scene}`,
      category: 'scene',
      title: dest.title,
      subtitle: dest.subtitle,
      keywords: dest.keywords,
      action: { kind: 'switch-scene', scene: dest.scene },
    });
  }

  for (const dest of SETTINGS_DESTINATIONS) {
    items.push({
      id: `settings:${dest.tab}`,
      category: 'settings',
      title: dest.title,
      subtitle: dest.subtitle,
      keywords: dest.keywords,
      shortcut: dest.tab === 'appearance' ? 'Ctrl+,' : undefined,
      action: { kind: 'open-settings', tab: dest.tab },
    });
  }

  items.push(
    {
      id: 'command:new-session',
      category: 'command',
      title: '新建会话',
      subtitle: '在当前工作区创建新的对话会话',
      keywords: ['new', 'session', 'chat', 'create', '新建', '会话', '对话'],
      shortcut: 'Ctrl+N',
      action: { kind: 'new-session' },
    },
    {
      id: 'command:toggle-sidebar',
      category: 'command',
      title: '折叠 / 展开左侧栏',
      subtitle: '切换侧边栏显示状态',
      keywords: ['sidebar', 'toggle', 'collapse', '侧栏', '折叠'],
      shortcut: 'Ctrl+B',
      action: { kind: 'toggle-sidebar' },
    },
    {
      id: 'command:toggle-skin-mode',
      category: 'command',
      title: input.resolvedMode === 'dark' ? '切换至浅色皮肤 (Flint Paper)' : '切换至深色皮肤 (Flint Obsidian)',
      subtitle: '即时切换内置明暗皮肤并投影 CSS 令牌',
      keywords: ['theme', 'skin', 'dark', 'light', 'paper', 'obsidian', '皮肤', '深色', '浅色'],
      action: { kind: 'toggle-skin-mode' },
    },
  );

  if (input.secondaryVisible) {
    items.push({
      id: 'command:close-preview',
      category: 'command',
      title: '关闭右侧只读预览槽位',
      subtitle: '收起右侧预览并返回单栏主工作区',
      keywords: ['preview', 'close', 'pane', 'split', '预览', '关闭', '槽位'],
      shortcut: 'Ctrl+\\',
      action: { kind: 'close-preview' },
    });
  }

  return items;
}

function scoreItem(item: PaletteCommandItem, normalizedQuery: string): number {
  if (!normalizedQuery) return item.pinned ? 20 : 10;

  const title = item.title.toLowerCase();
  const subtitle = (item.subtitle ?? '').toLowerCase();
  const keywords = item.keywords.join(' ').toLowerCase();

  if (title === normalizedQuery) return 100;
  if (title.startsWith(normalizedQuery)) return 80;
  if (title.includes(normalizedQuery)) return 60;
  if (subtitle.includes(normalizedQuery)) return 40;
  if (keywords.includes(normalizedQuery)) return 30;

  // Lightweight subsequence match for abbreviations (e.g. "ns" -> "new session")
  let qi = 0;
  const combined = `${title} ${keywords}`;
  for (let i = 0; i < combined.length && qi < normalizedQuery.length; i += 1) {
    if (combined[i] === normalizedQuery[qi]) qi += 1;
  }
  return qi === normalizedQuery.length ? 15 : 0;
}

export function filterPaletteItems(
  items: readonly PaletteCommandItem[],
  query: string,
): PaletteCommandItem[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];

  const scored: Array<{ item: PaletteCommandItem; score: number }> = [];
  for (const item of items) {
    const score = scoreItem(item, normalized);
    if (score > 0) {
      scored.push({ item, score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(entry => entry.item);
}

export const CATEGORY_LABELS: Readonly<Record<PaletteItemCategory, string>> = {
  session: '会话',
  workspace: '工作区',
  scene: '场景切换',
  settings: '设置直达',
  command: '常用命令',
};
