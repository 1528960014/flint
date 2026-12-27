import { isDesktopRuntime } from '@/infrastructure/runtime';
import { compose, members, type Route } from '../catalog/pagesComposer';
import { openHome } from './navigation';

const APPEARANCE_DRILLS: Readonly<Record<string, string>> = {
  'sidebar-navigation': 'appearance.sidebar',
  characters: 'appearance.characters',
  'desktop-cards': 'appearance.cards',
};

const CONNECTIVITY_DRILLS: Readonly<Record<string, string>> = {
  weixin: 'conn.weixin',
  mobile: 'conn.mobile',
  ssh: 'conn.ssh',
};

/** Whether the active route represents a drill-in sub-page with a back bar and Esc pop. */
export function isSubPageRoute(route: Route): boolean {
  if (!route.subPage) return false;
  if (route.page === 'appearance' && route.subPage === 'desktop-cards') {
    return isDesktopRuntime();
  }
  return true;
}

const MODELS_DRILLS: Readonly<Record<string, string>> = {
  pool: 'models.pool',
  subscriptions: 'models.subscriptions',
};

const ORCHESTRATION_DRILLS: Readonly<Record<string, string>> = {
  'subagent-models': 'subagents.models',
};

const PERMISSIONS_DRILLS: Readonly<Record<string, string>> = {
  'decision-model': 'permissions.approval',
};

const BROWSER_CONTROL_DRILLS: Readonly<Record<string, string>> = {
  fingerprint: 'browser.fingerprint',
  'external-control': 'browser.externalControl',
};

const MEDIA_DRILLS: Readonly<Record<string, string>> = {
  'voice-models': 'media.voiceModels',
  'voice-cloud': 'media.voiceCloud',
  'voice-vocabulary': 'media.vocabulary',
};

const STORAGE_DRILLS: Readonly<Record<string, string>> = {
  snapshots: 'data.snapshots',
  usage: 'data.usage',
  'archived-sessions': 'data.archived',
};

const MEMORY_DRILLS: Readonly<Record<string, string>> = {
  'chief-vector': 'memory.dimensions',
};

const CHAT_INPUT_DRILLS: Readonly<Record<string, string>> = {
  'session-advanced': 'session.advanced',
  shortcuts: 'shortcuts',
};

const DEVTOOLS_DRILLS: Readonly<Record<string, string>> = {
  editor: 'devtools.editor',
  terminal: 'devtools.terminal',
  workspace: 'devtools.workspace',
};

/** Resolve the parent DrillRow id so returning from a sub-page restores focus cleanly. */
export function parentDrillIdFor(route: Route): string | undefined {
  if (!route.subPage) return undefined;
  if (route.page === 'appearance') return APPEARANCE_DRILLS[route.subPage];
  if (route.page === 'connectivity') return CONNECTIVITY_DRILLS[route.subPage];
  if (route.page === 'models') {
    return MODELS_DRILLS[route.subPage] ?? (route.subPage.startsWith('provider:') ? route.subPage : undefined);
  }
  if (route.page === 'orchestration') return ORCHESTRATION_DRILLS[route.subPage];
  if (route.page === 'permissions') return PERMISSIONS_DRILLS[route.subPage];
  if (route.page === 'browser-control') return BROWSER_CONTROL_DRILLS[route.subPage];
  if (route.page === 'media') return MEDIA_DRILLS[route.subPage];
  if (route.page === 'storage') return STORAGE_DRILLS[route.subPage];
  if (route.page === 'memory') return MEMORY_DRILLS[route.subPage];
  if (route.page === 'devtools') return DEVTOOLS_DRILLS[route.subPage];
  if (route.page === 'mcp' && route.subPage.startsWith('mcp:')) {
    return `mcp.${route.subPage.slice('mcp:'.length)}`;
  }
  if (route.page === 'chat-input') {
    return CHAT_INPUT_DRILLS[route.subPage] ?? route.subPage;
  }
  return members(route.page).find(id => compose({ pageId: id }).subPage === route.subPage);
}

/** Return to the owning hub/parent page and ask useRowFocus to restore the trigger row. */
export function popSubPage(route: Route): void {
  if (route.page === 'mcp' && route.subPage?.startsWith('mcp:')) {
    openHome('mcp', parentDrillIdFor(route));
    return;
  }
  openHome(route.page, parentDrillIdFor(route));
}
