import type { SettingsDestination, SettingsPageId, SettingsSectionId, SettingsViewId } from '../settingsTypes';

export const segments = [
  ['general', 'appearance', 'chat-input', 'connectivity'],
  ['models', 'acp', 'mcp', 'media', 'memory', 'orchestration', 'permissions', 'browser-control', 'devtools', 'tools', 'storage'],
  ['diagnostics', 'updates-about'],
] as const;
export type Page = typeof segments[number][number];
export type Route = { page: Page; subPage?: string; rowId?: string };
export type Location = { subPage?: string; rowId?: string; hub?: boolean; restore?: boolean; flash?: boolean };

const pages = {
  'application.general': { page: 'general' },
  'application.appearance': { page: 'appearance' },
  'application.input': { page: 'chat-input' },
  'application.network': { page: 'connectivity' },
  'application.remote': { page: 'connectivity', subPage: 'ssh', rowId: 'conn.ssh' },
  'ai.models': { page: 'models' },
  'ai.media': { page: 'media' },
  'ai.session': { page: 'chat-input', rowId: 'session' },
  'ai.memory': { page: 'memory' },
  'ai.execution': { page: 'orchestration' },
  'ai.permissions': { page: 'permissions' },
  'development.editor': { page: 'devtools', subPage: 'editor' },
  'development.terminal': { page: 'devtools', subPage: 'terminal' },
  'development.workspace': { page: 'devtools', subPage: 'workspace' },
  'tools.mcp': { page: 'mcp' },
  'tools.web-search': { page: 'tools', subPage: 'web-search' },
  'tools.desktop-control': { page: 'browser-control' },
  'tools.external-agents': { page: 'acp' },
  'tools.automation': { page: 'tools', subPage: 'automation' },
  'tools.modules': { page: 'tools', subPage: 'modules' },
  'data.usage': { page: 'storage', subPage: 'usage' },
  'data.storage': { page: 'storage', subPage: 'snapshots' },
  'data.backup': { page: 'storage', rowId: 'backup' },
  'data.archived': { page: 'storage', subPage: 'archived-sessions' },
  'data.diagnostics': { page: 'diagnostics' },
} as const satisfies Record<SettingsPageId, Route>;

const sections = {
  updates: { page: 'updates-about', rowId: 'updates' },
  'sidebar-navigation': { subPage: 'sidebar-navigation', rowId: 'appearance.sidebar' },
  'desktop-cards': { subPage: 'desktop-cards', rowId: 'appearance.cards' },
  'chat-width': { rowId: 'appearance.chatWidth' },
  'proxy-auth': { rowId: 'conn.proxyAuth' },
  weixin: { subPage: 'weixin', rowId: 'conn.weixin' },
  shortcuts: { subPage: 'shortcuts', rowId: 'shortcuts' },
  'message-sending': { rowId: 'message-sending' }, 'text-selection': { rowId: 'text-selection' },
  btw: { subPage: 'session-advanced', rowId: 'btw' }, session: { rowId: 'session' }, compaction: { subPage: 'session-advanced', rowId: 'compaction' },
  memory: { rowId: 'memory' }, 'memory-workbench': { rowId: 'memory-workbench' }, vector: { rowId: 'vector' },
  'image-generation': { rowId: 'image-generation' }, 'stream-timeouts': { rowId: 'stream-timeouts' },
  'execution-budget': { rowId: 'execution-budget' }, subagents: { rowId: 'subagents' }, chief: { rowId: 'chief' },
  'workspace-search': { rowId: 'workspace-search' }, worktrees: { rowId: 'worktrees' }, git: { rowId: 'git' },
  'quick-actions': { rowId: 'quick-actions' }, hooks: { rowId: 'hooks' },
  backup: { rowId: 'backup' }, 'external-import': { rowId: 'external-import' },
} as const satisfies Record<SettingsSectionId, Partial<Route>>;
const views = {
  local: 'local', accounts: 'accounts', ssh: 'ssh', json: 'json',
} as const satisfies Record<SettingsViewId, SettingsViewId>;
export const LEGACY_DESTINATION_REDIRECTS = { pages, views, sections };

export function compose({ pageId, sectionId, viewId }: SettingsDestination, location?: Location): Route {
  const route: Route = { ...pages[pageId], ...(sectionId && sections[sectionId]),
    ...(viewId && { rowId: views[viewId] }), ...location };
  if (location?.hub) delete route.subPage;
  return route;
}

export const legacyIds = Object.keys(pages) as SettingsPageId[];
export function members(page: Page) {
  return legacyIds.filter(id => pages[id].page === page);
}
export function home(page: Page): SettingsDestination {
  if (page === 'updates-about') return { pageId: 'application.general', sectionId: 'updates' };
  return { pageId: members(page)[0] };
}
export function isHub(page: Page) { return page === 'devtools' || page === 'tools' || page === 'storage'; }
