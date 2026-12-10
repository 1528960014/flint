import type { SessionMetadata, SessionSearchHit } from '@/daemon-sdk/types/session';
import { BUILTIN_SKINS, compactUiLabel } from '@/tokens';
import type { WorkspaceInfo } from '@/daemon-sdk/types/workspace';
import { PRIMARY_SCENES, type PrimarySceneId } from '@/domains/contracts/primaryScenes';
import type { SettingsTabId } from '@/domains/contracts/navigation';

export type PaletteItemCategory = 'content' | 'session' | 'workspace' | 'scene' | 'settings' | 'command';

export type PaletteAction =
  | { kind: 'select-session'; sessionId: string }
  | { kind: 'open-content-hit'; sessionId: string; turnId?:string; turnIndex?:number }
  | { kind: 'switch-workspace'; workspaceId: string }
  | { kind: 'switch-scene'; scene: PrimarySceneId }
  | { kind: 'open-settings'; tab: SettingsTabId }
  | { kind: 'new-session' }
  | { kind: 'toggle-sidebar' }
  | { kind: 'toggle-skin-mode' }
  | { kind: 'select-skin'; skinId: string }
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
  customSkins?: Readonly<Record<string, { name: string }>>;
}

import { legacySettings, surfaceSettings } from '@/domains/contracts/extraSettings';

const SETTINGS_DESTINATIONS: ReadonlyArray<{
  tab: SettingsTabId;
  title: string;
  subtitle: string;
  keywords: string[];
}> = [
  ...surfaceSettings.map(([tab,label,subtitle]) => ({tab,title:'设置 · ' + label,subtitle,keywords:[tab,label,subtitle]})),
  {
    tab: 'appearance',
    title: '设置 · 外观与皮肤',
    subtitle: '21-Role皮肤切换、JSON导入与中文字体锁重',
    keywords: ['settings', 'appearance', 'skin', 'theme', 'font', '外观', '皮肤', '主题', '字体'],
  },
  {
    tab: 'general',
    title: '设置 · 通用与语言',
    subtitle: '语言i18n、Enter发送偏好与侧栏设置',
    keywords: ['settings', 'general', 'language', 'i18n', 'locale', '通用', '语言'],
  },
  {
    tab: 'models',
    title: '设置 · 模型与供应商',
    subtitle: '默认对话模型、供应商API与ACP账号',
    keywords: ['settings', 'models', 'provider', 'ai', 'acp', '模型', '供应商'],
  },
  {
    tab: 'acp',
    title: '设置 · 引擎与工具',
    subtitle: '查看ACP、浏览器和语音引擎',
    keywords: ['settings', 'acp', 'engine', '引擎', '工具'],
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
    subtitle: '查看web-ui-next轨道与运行时信息',
    keywords: ['settings', 'about', 'track', 'version', '关于', '双轨'],
  },
];

export function contentHitItems(hits: readonly SessionSearchHit[]): PaletteCommandItem[] {
  return hits.map((hit, index) => ({
    id: `content:${hit.sessionId}:${index}`,
    category: 'content',
    title: hit.title,
    subtitle: hit.snippet,
    keywords: [],
    action: { kind: 'open-content-hit', sessionId: hit.sessionId, turnId:hit.turnId, turnIndex:hit.turnIndex },
  }));
}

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

  for (const dest of PRIMARY_SCENES) {
    items.push({
      id: `scene:${dest.id}`,
      category: 'scene',
      title: compactUiLabel(dest.title),
      subtitle: compactUiLabel(dest.subtitle),
      keywords: [dest.title, ...dest.keywords],
      action: { kind: 'switch-scene', scene: dest.id },
    });
  }

  for (const dest of SETTINGS_DESTINATIONS) {
    items.push({
      id: `settings:${dest.tab}`,
      category: 'settings',
      title: compactUiLabel(dest.title),
      subtitle: compactUiLabel(dest.subtitle),
      keywords: [dest.title, ...dest.keywords, ...Object.entries(legacySettings).filter(([, tab]) => tab === dest.tab).map(([id]) => id)],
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
      subtitle: '即时切换内置明暗皮肤并投影CSS令牌',
      keywords: ['theme', 'skin', 'dark', 'light', 'paper', 'obsidian', '皮肤', '深色', '浅色'],
      action: { kind: 'toggle-skin-mode' },
    },
  );

  for (const [skinId, skin] of Object.entries({ ...BUILTIN_SKINS, ...input.customSkins })) {
    items.push({
      id: `skin:${skinId}`, category: 'command', title: `使用皮肤 · ${skin.name}`,
      keywords: ['skin', 'theme', '切皮肤', '换肤', '主题', skinId, skin.name],
      action: { kind: 'select-skin', skinId },
    });
  }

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

export function filterPaletteItems<T extends PaletteCommandItem>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...items];

  const scored: Array<{ item: T; score: number }> = [];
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
  content: '会话内容命中',
  workspace: '工作区',
  scene: '场景切换',
  settings: '设置直达',
  command: '常用命令',
};
