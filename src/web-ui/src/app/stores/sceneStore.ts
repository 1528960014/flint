/**
 * sceneStore — SceneBar tab lifecycle + scene navigation history.
 *
 * Tab rules:
 *   - Every explicitly opened scene stays in openTabs until the user closes it.
 *     Each session tab references one session of one device; several
 *     sessions of a workspace, and sessions of other devices, keep their own
 *     tabs. The shell-owned sessionSceneLifecycle retires a tab when its
 *     session disappears from the rendered device; tabs of other devices stay
 *     until the user closes them, and activating one renders its device.
 *   - Pinned tabs stay ahead of regular tabs; closeability is an independent
 *     scene-definition capability.
 *   - The app starts with no tabs. SceneViewport owns the tabless welcome
 *     surface until the first scene is explicitly opened.
 *
 * Navigation history (navHistory / navCursor):
 *   - Records explicit scene navigation, independently of pane command focus.
 *   - goBack / goForward select and reveal the destination's owning pane.
 *   - Both skip entries whose tabs have since been closed.
 *   - closeScene removes all history entries for the closed tab,
 *     so forward can never point to a closed tab.
 */

import { create } from 'zustand';
import {
  createPaneState,
  focusedScene,
  otherPane,
  paneFallback,
  reconcilePaneState,
  sceneSelection,
  selectedScene,
  selectedSessionTab,
  selectCanvasInPane,
  selectSceneInPane,
  standaloneSettingsPane,
  tabPane,
  vacantSelection,
  workbenchPanes,
  type ScenePaneState,
  type WorkbenchPane,
} from '../workbench/scenePaneModel';
import { selectWorkbenchPaneHasSession, workbenchPaneLayoutStore } from '../workbench/workbenchPaneLayoutStore';
import { useContentResourceStore } from '../workbench/contentResourceStore';
import { requestContentClose } from '../workbench/contentResourceLifecycle';
import { requestMiniAppClose } from '../scenes/sparks/miniAppLifecycle';
import { getActiveSurfaceId, getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { getDeviceOpenIntent } from '@/infrastructure/peer-device/deviceOpenIntent';
import {
  SCENE_TAB_REGISTRY,
  getSceneDef,
  getMiniAppSceneDef,
  isGlobalOverlaySceneId,
  isSceneTabClosable,
} from '../scenes/registry';
import { snapCellCount } from '../workbench/snap/snapTree';
import {
  resetWorkbenchSnapStoreForTest,
  useWorkbenchSnapStore,
} from '../workbench/snap/workbenchSnapStore';
import { moduleRegistry } from '../scenes/modules';
import { getSceneNav } from '../scenes/nav-registry';
import { useNavSceneStore } from './navSceneStore';
import { useSettingsStore } from '../scenes/settings/settingsStore';
import {
  getInteractionMotion,
  type InteractionMotion,
} from '@/shared/utils/motionPreference';
import {
  getSceneViewId,
  getSessionSceneTabId,
  isSessionSceneId,
  type ArchivedSceneTab,
  type SceneTab,
  type SceneTabArchiveReason,
  type SceneTabId,
  type SessionSceneTarget,
} from '../components/SceneBar/types';
import {
  abandonSettingsDraftsForContextSwitch,
  requestAllSettingsDraftsExit,
  getSettingsDraftSnapshot,
  subscribeSettingsDrafts,
} from '@/infrastructure/config/settingsDraftRegistry';
import {
  clearPersistedPinnedSceneTabs,
  loadPersistedPinnedSceneTabs,
  savePersistedPinnedSceneTabs,
} from './sceneTabPersistence';

function getSceneDefOrMiniapp(id: SceneTabId) {
  const d = getSceneDef(id);
  if (d) return d;
  if (typeof id === 'string' && id.startsWith('spark:')) {
    const appId = (id as string).slice('spark:'.length);
    return getMiniAppSceneDef(appId);
  }
  return undefined;
}

function isClosableScene(id: SceneTabId): boolean {
  if (id.startsWith('content:')) return true;
  return isSceneTabClosable(getSceneDefOrMiniapp(id));
}

function buildSceneTab(id: SceneTabId, now: number): SceneTab {
  return { id, lastUsed: now };
}

function rememberSession(tab: SceneTab, session: SessionSceneTarget): SceneTab {
  return { ...tab, session, sessionHistory: [session.sessionId] };
}

/** Session tabs kept open; past this the least recently used idle ones archive. */
const MAX_SESSION_TABS = 12;
/** Archived tabs retained in the top-bar drawer for instant recall. */
const MAX_ARCHIVED_TABS = 24;

function mergeArchivedTabs(
  existing: readonly ArchivedSceneTab[],
  incoming: readonly ArchivedSceneTab[],
): ArchivedSceneTab[] {
  if (incoming.length === 0) return [...existing];
  const incomingIds = new Set(incoming.map(entry => entry.tab.id));
  return [...incoming, ...existing.filter(entry => !incomingIds.has(entry.tab.id))].slice(0, MAX_ARCHIVED_TABS);
}

/** Close the least recently used session tabs beyond the limit, never `keep` or a shown one. */
function capSessionTabs(
  tabs: SceneTab[],
  keep: SceneTabId,
  shown: ReadonlySet<SceneTabId>,
): { tabs: SceneTab[]; evicted: SceneTab[] } {
  const sessions = tabs.filter(tab => tab.session && !tab.pinned);
  if (sessions.length <= MAX_SESSION_TABS) return { tabs, evicted: [] };
  const closable = sessions.filter(tab => tab.id !== keep && !shown.has(tab.id) && !isHeldSessionTab(tab))
    .sort((a, b) => a.lastUsed - b.lastUsed)
    .slice(0, sessions.length - MAX_SESSION_TABS);
  const closed = new Set(closable.map(tab => tab.id));
  return {
    tabs: tabs.filter(tab => !closed.has(tab.id)),
    evicted: closable,
  };
}

/** Shell adapter: the tab owner never loads history or changes runtime state. */
export interface SessionSceneNavigation {
  current: () => SessionSceneTarget | null;
  isActive: (target: SessionSceneTarget) => boolean;
  activate: (target: SessionSceneTarget, isCurrent: () => boolean) => Promise<boolean>;
  /** Whether the referenced session is currently running, queued, or awaiting user attention. */
  isBusy?: (target: SessionSceneTarget) => boolean;
  /** Human-readable title snapshot for archiving a tab without losing its display name. */
  getTitle?: (target: SessionSceneTarget) => string | undefined;
}

interface SessionSceneOpenOptions {
  /** Commit contextual content only after the owning session is presented. */
  onActivated?: () => void;
  isCurrent?: () => boolean;
  revealCanvas?: boolean;
  /** Authoritative selection updates can retain focus in the other pane. */
  focus?: boolean;
  /** Open as a transient browse tab that auto-archives when switching away if untouched. */
  ephemeral?: boolean;
}

let sessionNavigation: SessionSceneNavigation | undefined;
let navigationRequest = 0;
let coalescedNavigation: { key: string; isCurrent: () => boolean; promise: Promise<boolean> } | undefined;
const contentClosingRequests = new Map<SceneTabId, Promise<void>>();
const contentSurfaceTabs = new Map<string, ScenePaneState>();
const restoredPinnedSessionTabIds = new Set<SceneTabId>();
let pinnedTabTitleResolver: ((tab: SceneTab) => string | undefined) | undefined;

export function registerPinnedTabTitleResolver(
  resolver: (tab: SceneTab) => string | undefined,
): () => void {
  pinnedTabTitleResolver = resolver;
  savePersistedPinnedSceneTabs(useSceneStore.getState().openTabs, pinnedTabTitleResolver);
  return () => {
    if (pinnedTabTitleResolver === resolver) {
      pinnedTabTitleResolver = undefined;
    }
  };
}

export function isRestoredPinnedTabAwaitingHydration(tabId: SceneTabId): boolean {
  return restoredPinnedSessionTabIds.has(tabId);
}

export function markRestoredPinnedTabHydrated(tabId: SceneTabId): void {
  restoredPinnedSessionTabIds.delete(tabId);
}

export function syncPersistedPinnedSceneTabs(): void {
  savePersistedPinnedSceneTabs(useSceneStore.getState().openTabs, pinnedTabTitleResolver);
}

function resolveNavSceneId(sceneId: SceneTabId | null): SceneTabId | null {
  if (sceneId === null || sceneId === 'settings') return null;
  return getSceneNav(sceneId) ? sceneId : null;
}

interface SceneState extends ScenePaneState {
  /** Projection of the focused pane's scene; canvas/empty focus has no scene id. */
  activeTabId: SceneTabId | null;
  focusPane: (pane: WorkbenchPane) => void;
  selectCanvas: () => void;
  revealCanvas: () => void;
  moveScene: (id: SceneTabId, pane: WorkbenchPane, targetId?: SceneTabId, placement?: 'before' | 'after') => Promise<boolean>;
  pendingTabId: SceneTabId | null;
  /** Ordered scene destinations; changing command focus does not append history. */
  navHistory: SceneTabId[];
  /** Index of the current position in navHistory. */
  navCursor: number;
  /** Input source for the latest active-scene change. */
  navigationMotion: InteractionMotion;
  navigationSequence: number;

  openScene:    (id: SceneTabId, options?: { ephemeral?: boolean }) => void;
  openContentScene: (resourceId: string, focus?: boolean) => void;
  /** Called after authoritative session selection, replaces only its workspace slot. */
  openSessionScene: (target: SessionSceneTarget, options?: SessionSceneOpenOptions) => void;
  /** Promote an ephemeral browse session tab to a permanent top-bar tab (e.g. when user sends a message). */
  promoteSessionTab: (sessionId: string, surfaceId?: string) => void;
  /** Contextual navigation may only activate the existing, unchanged session reference. */
  activateSessionScene: (target: SessionSceneTarget, options?: SessionSceneOpenOptions) => void;
  updateSessionScene: (target: SessionSceneTarget) => void;
  /** Resource reconciliation never deletes or stops the referenced sessions. */
  reconcileSessionScenes: (
    targets: ReadonlyMap<string, SessionSceneTarget>,
    options?: { keepUnloadedIds?: ReadonlySet<SceneTabId> },
  ) => void;
  activateScene:(id: SceneTabId) => void;
  closeScene:   (id: SceneTabId) => void | Promise<void>;
  togglePinScene: (id: SceneTabId) => void;
  reorderScene: (id: SceneTabId, targetId: SceneTabId, placement?: 'before' | 'after') => void;
  goBack:       () => void;
  goForward:    () => void;
  /** Last non-global workbench tab active before entering a full-screen global page. */
  lastWorkbenchTabId: SceneTabId | null;
  returnToWorkbench: () => void;
  /** Tabs silently tucked away from the top strip (auto-archived, cleared, or recently closed). */
  archivedTabs: ArchivedSceneTab[];
  archiveSceneTabs: (
    ids: readonly SceneTabId[],
    reason: SceneTabArchiveReason,
    titleSnapshots?: Readonly<Record<string, string>>,
  ) => ArchivedSceneTab[];
  restoreArchivedTab: (id: SceneTabId) => void;
  restoreArchivedBatch: (entries: readonly ArchivedSceneTab[]) => void;
  /** Reset tabs/history when entering or exiting Peer Device Mode. */
  resetForPeerSwitch: (restoreContent?: boolean) => void;
  /**
   * Show a session of another device in the primary pane at once, before its
   * device is rendered. The tab survives the switch and session reconciliation
   * while the cross-device open that owns it runs (see `DeviceOpenIntent`), so
   * the session's loading presentation stays on screen the whole time.
   */
  holdSessionScene: (target: SessionSceneTarget) => void;
}

/** The session tab a running cross-device open shows; never reconciled away. */
function isHeldSessionTab(tab: SceneTab): boolean {
  const intent = getDeviceOpenIntent();
  return Boolean(intent?.sessionId && tab.session
    && tab.session.sessionId === intent.sessionId && tab.session.surfaceId === intent.surfaceId);
}

function buildDefaultTabs(): SceneTab[] {
  const now = Date.now();
  return SCENE_TAB_REGISTRY
    .filter(d => d.defaultOpen)
    .map(d => buildSceneTab(d.id, now));
}

/**
 * Keeps user-pinned tabs first, then default-pinned scene types (e.g. sessions)
 * ahead of regular tabs, without opening or protecting them.
 */
function orderPinnedTabsFirst(tabs: SceneTab[]): SceneTab[] {
  const rank = (tab: SceneTab): number => {
    if (tab.pinned === true) return 0;
    if (tab.pinned === undefined && getSceneDefOrMiniapp(tab.id)?.pinned) return 1;
    return 2;
  };
  let needsOrder = false;
  for (let i = 1; i < tabs.length; i++) {
    if (rank(tabs[i]) < rank(tabs[i - 1])) {
      needsOrder = true;
      break;
    }
  }
  if (!needsOrder) return tabs;
  return [
    ...tabs.filter(tab => rank(tab) === 0),
    ...tabs.filter(tab => rank(tab) === 1),
    ...tabs.filter(tab => rank(tab) === 2),
  ];
}

/** Push id to history, trimming any forward entries. Deduplicates consecutive same id. */
function pushHistory(history: SceneTabId[], cursor: number, id: SceneTabId) {
  const trimmed = history.slice(0, cursor + 1);
  if (trimmed[trimmed.length - 1] === id) {
    return { navHistory: trimmed, navCursor: trimmed.length - 1 };
  }
  return { navHistory: [...trimmed, id], navCursor: trimmed.length };
}

/** Remove all occurrences of id from history and recalculate cursor. */
function removeFromHistory(
  history: SceneTabId[],
  cursor: number,
  removedId: SceneTabId,
  newActiveId: SceneTabId | null,
) {
  const newHistory = history.filter(h => h !== removedId);
  if (newHistory.length === 0) return { navHistory: [] as SceneTabId[], navCursor: -1 };
  if (history[cursor] !== removedId) {
    return { navHistory: newHistory, navCursor: history.slice(0, cursor + 1).filter(id => id !== removedId).length - 1 };
  }
  const idx = newActiveId ? newHistory.lastIndexOf(newActiveId) : -1;
  const newCursor = idx !== -1 ? idx : Math.min(cursor, newHistory.length - 1);
  return { navHistory: newHistory, navCursor: newCursor };
}

function buildInitialTabs(): { tabs: SceneTab[]; activeId: SceneTabId | null } {
  const defaults = buildDefaultTabs();
  const persistedPinned = loadPersistedPinnedSceneTabs();
  restoredPinnedSessionTabIds.clear();
  for (const tab of persistedPinned) {
    if (isSessionSceneId(tab.id) && tab.session) {
      restoredPinnedSessionTabIds.add(tab.id);
    }
  }
  const persistedIds = new Set(persistedPinned.map(tab => tab.id));
  const merged = orderPinnedTabsFirst([
    ...persistedPinned,
    ...defaults.filter(tab => !persistedIds.has(tab.id)),
  ]);
  return {
    tabs: merged,
    activeId: defaults[0]?.id ?? null,
  };
}

const { tabs: initialTabs, activeId: initialActiveId } = buildInitialTabs();

export const useSceneStore = create<SceneState>((set, get) => ({
  ...createPaneState(initialTabs, initialActiveId),
  activeTabId: initialActiveId,
  pendingTabId: null,
  navHistory: initialActiveId ? [initialActiveId] : [],
  navCursor: initialActiveId ? 0 : -1,
  navigationMotion: 'instant',
  navigationSequence: 0,
  lastWorkbenchTabId: initialActiveId && !isGlobalOverlaySceneId(initialActiveId) ? initialActiveId : null,
  archivedTabs: [],

  archiveSceneTabs: (ids, reason, titleSnapshots) => {
    if (ids.length === 0) return [];
    const state = get();
    const idSet = new Set(ids);
    const shownIds = new Set(
      workbenchPanes
        .map(pane => selectedScene(state.paneSelections[pane]))
        .filter((value): value is SceneTabId => Boolean(value)),
    );
    const now = Date.now();
    const toArchive: ArchivedSceneTab[] = [];
    const removedIds = new Set<SceneTabId>();

    for (const tab of state.openTabs) {
      if (!idSet.has(tab.id)) continue;
      if (tab.pinned || tab.id === state.activeTabId || tab.id === state.pendingTabId || shownIds.has(tab.id)) {
        continue;
      }
      if (isHeldSessionTab(tab) || !isClosableScene(tab.id)) continue;
      if (tab.contentId || tab.id.startsWith('spark:')) continue;
      removedIds.add(tab.id);
      toArchive.push({
        tab,
        archivedAt: now,
        reason,
        titleSnapshot: titleSnapshots?.[tab.id],
      });
    }

    if (toArchive.length === 0) return [];
    const remainingTabs = state.openTabs.filter(tab => !removedIds.has(tab.id));
    const panes = reconcilePaneState({ ...state, openTabs: remainingTabs });
    const navHistory = state.navHistory.filter(id => !removedIds.has(id));
    const activeTabId = focusedScene(panes);
    const navCursor = activeTabId
      ? state.navHistory.slice(0, state.navCursor + 1).filter(id => !removedIds.has(id)).length - 1
      : -1;

    set({
      ...projectPaneState(panes),
      navHistory,
      navCursor,
      archivedTabs: mergeArchivedTabs(state.archivedTabs, toArchive),
    });
    return toArchive;
  },

  restoreArchivedTab: (id) => {
    const state = get();
    const entry = state.archivedTabs.find(candidate => candidate.tab.id === id);
    if (!entry) return;
    set(current => ({
      archivedTabs: current.archivedTabs.filter(candidate => candidate.tab.id !== id),
    }));
    if (entry.tab.session) {
      get().openSessionScene(entry.tab.session);
    } else {
      get().openScene(entry.tab.id);
    }
  },

  restoreArchivedBatch: (entries) => {
    if (entries.length === 0) return;
    set(state => {
      const existingIds = new Set(state.openTabs.map(tab => tab.id));
      const restoreIds = new Set(entries.map(entry => entry.tab.id));
      const restoredTabs = entries
        .map(entry => entry.tab)
        .filter(tab => !existingIds.has(tab.id));
      if (restoredTabs.length === 0) {
        return {
          archivedTabs: state.archivedTabs.filter(entry => !restoreIds.has(entry.tab.id)),
        };
      }
      const nextTabs = orderPinnedTabsFirst([...state.openTabs, ...restoredTabs]);
      return {
        openTabs: nextTabs,
        archivedTabs: state.archivedTabs.filter(entry => !restoreIds.has(entry.tab.id)),
      };
    });
  },

  returnToWorkbench: () => {
    const snap = useWorkbenchSnapStore.getState();
    if (snap.resumeFromGlobalPage()) {
      const resumedMember = snap.members[snap.focusedCell] ?? Object.values(snap.members)[0];
      if (resumedMember && resumedMember !== 'canvas') {
        get().activateScene(resumedMember);
      } else if (resumedMember === 'canvas') {
        get().selectCanvas();
      }
      return;
    }

    const state = get();
    const fallback =
      (state.lastWorkbenchTabId && state.openTabs.some(tab => tab.id === state.lastWorkbenchTabId)
        ? state.lastWorkbenchTabId
        : null)
      ?? [...state.openTabs]
        .filter(tab => !isGlobalOverlaySceneId(tab.id))
        .sort((a, b) => b.lastUsed - a.lastUsed)[0]?.id
      ?? null;

    if (fallback) {
      const fallbackTab = state.openTabs.find(tab => tab.id === fallback);
      if (fallbackTab?.ephemeral) {
        openSceneTarget(fallback, undefined, { ephemeral: true });
      } else {
        get().activateScene(fallback);
      }
      return;
    }

    if (state.activeTabId && isClosableScene(state.activeTabId)) {
      void get().closeScene(state.activeTabId);
    }
  },

  focusPane: pane => {
    const state = get();
    if (state.focusedPane === pane) return;
    navigationRequest++;
    set({ focusedPane: pane, activeTabId: selectedScene(state.paneSelections[pane]), pendingTabId: null });
  },
  selectCanvas: () => { void navigateWorkbench(state => ({ panes: selectCanvasInPane(state) }), { coalesceKey: 'select-canvas' }); },
  revealCanvas: () => { void navigateWorkbench(state => ({
    panes: selectCanvasInPane(state, false), reveal: [state.canvasPane],
  }), { coalesceKey: 'reveal-canvas' }); },

  moveScene: (id, pane, targetId, placement = 'before') => {
    const source = get().openTabs.find(tab => tab.id === id);
    if (!source) return Promise.resolve(false);
    return navigateWorkbench(state => {
      const tabs = state.openTabs.filter(tab => tab.id !== id);
      const index = targetId ? tabs.findIndex(tab => tab.id === targetId && tabPane(tab) === pane) : -1;
      const promotedSource: SceneTab = { ...source, pane, lastUsed: Date.now() };
      delete promotedSource.ephemeral;
      tabs.splice(index < 0 ? tabs.length : index + (placement === 'after' ? 1 : 0), 0, promotedSource);
      const panes = selectSceneInPane({ ...state, openTabs: orderPinnedTabsFirst(tabs) }, id);
      return { panes, motion: 'instant', history: pushHistory(state.navHistory, state.navCursor, id) };
    }, { isCurrent: () => get().openTabs.find(tab => tab.id === id) === source });
  },

  openScene: (requestedId, options) => {
    // Keep scene destinations sent by older clients on the owning settings page.
    if (requestedId === 'ecosystem-compatibility') {
      useSettingsStore.getState().openDestination({ pageId: 'data.backup', sectionId: 'external-import' });
      openSceneTarget('settings');
      return;
    }
    if (requestedId === 'file-viewer') {
      useNavSceneStore.getState().openNavScene('file-viewer');
      return;
    }
    const target = requestedId === 'session' ? sessionNavigation?.current() : undefined;
    if (requestedId === 'session' && !target) return;
    openSceneTarget(
      target ? getSessionSceneTabId(target) : requestedId,
      target ?? undefined,
      target && options?.ephemeral ? { ephemeral: true } : undefined,
    );
  },

  openSessionScene: (target, options) => openSceneTarget(getSessionSceneTabId(target), target, options),

  promoteSessionTab: (sessionId, surfaceId = getActiveSurfaceId()) => {
    const state = get();
    if (!state.openTabs.some(tab =>
      tab.ephemeral
      && tab.session?.sessionId === sessionId
      && tab.session.surfaceId === surfaceId
    )) {
      return;
    }
    set({
      openTabs: state.openTabs.map(tab => {
        if (!tab.ephemeral || tab.session?.sessionId !== sessionId || tab.session.surfaceId !== surfaceId) {
          return tab;
        }
        const promoted: SceneTab = { ...tab };
        delete promoted.ephemeral;
        return promoted;
      }),
    });
  },

  activateSessionScene: (target, options) => {
    const id = getSessionSceneTabId(target);
    const session = get().openTabs.find(tab => tab.id === id)?.session;
    if (!session || session.sessionId !== target.sessionId) return;
    const isCurrent = () => get().openTabs.find(tab => tab.id === id)?.session === session
      && (options?.isCurrent?.() ?? true);
    // Omit the creation target. Navigation can focus this tab, but cannot create
    // or replace it after an async activation or settings-draft exit.
    openSceneTarget(id, undefined, {
      isCurrent,
      revealCanvas: options?.revealCanvas,
      focus: options?.focus,
      onActivated: () => { if (isCurrent()) options?.onActivated?.(); },
    });
  },

  openContentScene: (resourceId, focus = true) => {
    if (!useContentResourceStore.getState().resources[resourceId]) return;
    const id: SceneTabId = `content:${resourceId}`;
    if (!get().openTabs.some(tab => tab.id === id)) {
      set(state => ({ openTabs: orderPinnedTabsFirst([...state.openTabs,
        { id, contentId: resourceId, lastUsed: Date.now() }]) }));
    }
    if (focus) get().activateScene(id);
  },

  updateSessionScene: (target) => {
    const id = getSessionSceneTabId(target);
    const state = get();
    if (!state.openTabs.some(tab => tab.id === id && tab.session !== target
      && (tab.session?.sessionId !== target.sessionId || tab.session.workspaceKey !== target.workspaceKey))) return;
    set({ openTabs: state.openTabs.map(tab => tab.id === id ? rememberSession(tab, target) : tab) });
  },

  reconcileSessionScenes: (targets, options) => {
    const state = get();
    const remapped = new Map<SceneTabId, SceneTabId>();
    const tabs = new Map<SceneTabId, SceneTab>();
    const activeSessionId = state.openTabs.find(tab => tab.id === state.activeTabId)?.session?.sessionId;
    for (const tab of state.openTabs) {
      if (!isSessionSceneId(tab.id)) {
        tabs.set(tab.id, tab);
        continue;
      }
      // Another device's sessions are not in this projection; its tabs stay.
      if (isHeldSessionTab(tab) || (tab.session && tab.session.surfaceId !== getActiveSurfaceId())) {
        tabs.set(tab.id, tab);
        continue;
      }
      const target = tab.session && targets.get(tab.session.sessionId);
      if (!target) {
        if (options?.keepUnloadedIds?.has(tab.id)) {
          tabs.set(tab.id, tab);
        } else {
          restoredPinnedSessionTabIds.delete(tab.id);
        }
        continue;
      }
      restoredPinnedSessionTabIds.delete(tab.id);
      const id = getSessionSceneTabId(target);
      const history = tab.sessionHistory?.filter(sessionId => {
        const entry = targets.get(sessionId);
        return entry?.surfaceId === target.surfaceId && entry.workspaceKey === target.workspaceKey;
      });
      const reconciled = id === tab.id && target.workspaceKey === tab.session?.workspaceKey
        && history?.length === tab.sessionHistory?.length
        ? tab : { ...tab, id, session: target, sessionHistory: history };
      remapped.set(tab.id, id);
      const existing = tabs.get(id);
      if (!existing || tab.id === state.activeTabId
        || (existing.session?.sessionId !== activeSessionId && tab.lastUsed > existing.lastUsed)) {
        tabs.set(id, reconciled);
      }
    }
    const nextTabs = [...tabs.values()];
    const nextArchivedTabs = state.archivedTabs.filter(entry => {
      if (!isSessionSceneId(entry.tab.id) || !entry.tab.session) return true;
      if (entry.tab.session.surfaceId !== getActiveSurfaceId()) return true;
      return targets.has(entry.tab.session.sessionId);
    });
    const archivedChanged = nextArchivedTabs.length !== state.archivedTabs.length;
    // Another device's session is shown only while its open renders that
    // device; an open that failed or was superseded leaves the tab unselected.
    const strandedId = [state.paneSelections.primary, state.paneSelections.secondary].map(selectedScene)
      .find(id => {
        const tab = id ? tabs.get(id) : undefined;
        return Boolean(tab?.session && tab.session.surfaceId !== getActiveSurfaceId() && !isHeldSessionTab(tab));
      }) ?? null;
    if (!strandedId && !archivedChanged && nextTabs.length === state.openTabs.length && nextTabs.every((tab, i) => tab === state.openTabs[i])) return;
    const activeId = state.activeTabId && (remapped.get(state.activeTabId) ?? state.activeTabId);
    const retainedActiveId = activeId && tabs.has(activeId) && activeId !== strandedId ? activeId : null;
    const mappedHistory = state.navHistory.map(id => remapped.get(id) ?? id);
    const navHistory = mappedHistory.filter(id => tabs.has(id));
    const retiredPendingTab = state.pendingTabId !== null
      && state.openTabs.some(tab => tab.id === state.pendingTabId)
      && !remapped.has(state.pendingTabId);
    if (retiredPendingTab) navigationRequest++;
    const selection = (pane: WorkbenchPane) => {
      const id = selectedScene(state.paneSelections[pane]);
      if (!id) return state.paneSelections[pane];
      const nextId = remapped.get(id) ?? id;
      return tabs.has(nextId) && nextId !== strandedId ? sceneSelection(nextId) : vacantSelection(pane, state.canvasPane);
    };
    const panes = reconcilePaneState({ ...state, openTabs: nextTabs,
      paneSelections: { primary: selection('primary'), secondary: selection('secondary') } });
    set({ ...projectPaneState(panes),
      ...(retiredPendingTab ? { pendingTabId: null } : {}),
      navHistory,
      navCursor: retainedActiveId
        ? mappedHistory.slice(0, state.navCursor + 1).filter(id => tabs.has(id)).length - 1 : -1,
      archivedTabs: nextArchivedTabs,
    });
    if (!retainedActiveId && state.activeTabId) {
      // Never fall back onto another device's tab: that would render the device.
      const local = nextTabs.filter(tab => !tab.session || tab.session.surfaceId === getActiveSurfaceId());
      const fallback = paneFallback(local, state.focusedPane)
        ?? [...local].sort((a, b) => b.lastUsed - a.lastUsed)[0]?.id;
      if (fallback) get().activateScene(fallback);
    }
  },

  activateScene: (id) => {
    get().openScene(id);
  },

  togglePinScene: id => set(state => {
    const nextTabs = orderPinnedTabsFirst(state.openTabs.map(tab => {
      if (tab.id !== id) return tab;
      const nextPinned = !Boolean(tab.pinned);
      if (!nextPinned) {
        restoredPinnedSessionTabIds.delete(id);
      }
      const updated: SceneTab = { ...tab, pinned: nextPinned };
      if (nextPinned) delete updated.ephemeral;
      return updated;
    }));
    return { openTabs: nextTabs };
  }),

  reorderScene: (id, beforeId, placement = 'before') => set(state => {
    const moved = state.openTabs.find(tab => tab.id === id);
    if (!moved || id === beforeId || !state.openTabs.some(tab => tab.id === beforeId)) return state;
    const promoted: SceneTab = { ...moved };
    delete promoted.ephemeral;
    const tabs = state.openTabs.filter(tab => tab.id !== id);
    tabs.splice(tabs.findIndex(tab => tab.id === beforeId) + (placement === 'after' ? 1 : 0), 0, promoted);
    return { openTabs: orderPinnedTabsFirst(tabs) };
  }),

  closeScene: (id) => {
    const scope = getActiveSurfaceScope();
    const performClose = (applicationStopped = false) => {
      if (!scope.isCurrent()) return;
      const state = get();
      const { openTabs } = state;
      if (!openTabs.some(tab => tab.id === id) || !isClosableScene(id)) return;

      const closingTab = openTabs.find(tab => tab.id === id);
      const contentId = closingTab?.contentId;
      return navigateWorkbench(current => {
        if (!current.openTabs.some(tab => tab.id === id)) return null;
        const closingActiveSession = isSessionSceneId(id) && id === current.activeTabId;
        // A background session close must not steal the currently viewed scene.
        // Only the active session can leave the shell idle, and only when no
        // session remains on the rendered surface.
        const hasRemainingSurfaceSession = current.openTabs.some(tab => tab.id !== id
          && tab.session?.surfaceId === getActiveSurfaceId());
        const enterIdleState = closingActiveSession && !hasRemainingSurfaceSession;
        const remainingTabs = current.openTabs.filter(tab => tab.id !== id);
        const nextState = enterIdleState
          ? {
              ...current,
              openTabs: remainingTabs,
              paneSelections: {
                ...current.paneSelections,
                [current.focusedPane]: vacantSelection(current.focusedPane, current.canvasPane),
              },
            }
          : { ...current, openTabs: remainingTabs };
        let panes = reconcilePaneState(nextState);
        if (!enterIdleState && panes.paneSelections[panes.focusedPane].kind === 'empty'
          && selectedScene(panes.paneSelections[otherPane(panes.focusedPane)])) {
          panes = { ...panes, focusedPane: otherPane(panes.focusedPane) };
        }
        const history = enterIdleState
          ? { navHistory: [], navCursor: -1 }
          : removeFromHistory(current.navHistory, current.navCursor, id, focusedScene(panes));
        return { panes, reveal: id === current.activeTabId ? [panes.focusedPane] : [],
          history };
      }, { guardSettings: false, onCommitted: () => {
        restoredPinnedSessionTabIds.delete(id);
        useWorkbenchSnapStore.getState().removeMember(id);
        if (contentId) useContentResourceStore.getState().remove(contentId);
        if (closingTab?.session && !isGlobalOverlaySceneId(id)) {
          const archivedTab: SceneTab = { ...closingTab, pinned: false };
          delete archivedTab.ephemeral;
          useSceneStore.setState(current => ({
            archivedTabs: mergeArchivedTabs(current.archivedTabs, [{
              tab: archivedTab,
              archivedAt: Date.now(),
              reason: 'closed',
              titleSnapshot: resolveArchiveTitleSnapshot(closingTab),
            }]),
          }));
        }
      } }).then(activated => {
        // Stopped apps — and Settings modal dismissal — must never stay stuck
        // open if fallback session activation fails or is superseded.
        if (!activated && (applicationStopped || id === 'settings') && scope.isCurrent()) {
          const current = get();
          if (!current.openTabs.some(tab => tab.id === id)) return;
          const panes = reconcilePaneState({ ...current, openTabs: current.openTabs.filter(tab => tab.id !== id) });
          // A failed fallback must not present an unactivated session.
          for (const pane of workbenchPanes) {
            if (selectedScene(current.paneSelections[pane]) === id) panes.paneSelections[pane] = vacantSelection(pane, panes.canvasPane);
          }
          const navHistory = current.navHistory.filter(tabId => tabId !== id);
          const activeTabId = focusedScene(panes);
          set({
            ...projectPaneState(panes),
            pendingTabId: null,
            navHistory,
            navCursor: activeTabId ? navHistory.lastIndexOf(activeTabId) : -1,
          });
        }
      });
    };

    if (id.startsWith('spark:')) {
      if (!get().openTabs.some(tab => tab.id === id)) return;
      return requestMiniAppClose(id.slice('spark:'.length), () => performClose(true));
    }
    const contentId = get().openTabs.find(tab => tab.id === id)?.contentId;
    if (contentId) {
      const pending = contentClosingRequests.get(id);
      if (pending) return pending;
      const scope = getActiveSurfaceScope();
      const request = requestContentClose(contentId).then(async approved => {
        if (approved && scope.isCurrent()) await performClose();
      }).finally(() => { if (contentClosingRequests.get(id) === request) contentClosingRequests.delete(id); });
      contentClosingRequests.set(id, request);
      return request;
    }
    if (id === 'settings') {
      const settingsWasActive = get().activeTabId === 'settings';
      const closedImmediately = requestAllSettingsDraftsExit(performClose);
      if (!closedImmediately && !settingsWasActive) get().openScene('settings');
      return;
    }
    return performClose();
  },

  goBack: () => navigateHistory(-1),
  goForward: () => navigateHistory(1),

  holdSessionScene: (target) => {
    navigationRequest++;
    const state = get();
    const id = getSessionSceneTabId(target);
    const previous = state.openTabs.find(tab => tab.id === id);
    const tab: SceneTab = {
      ...previous, id, pane: 'primary', session: target, lastUsed: Date.now(), sessionHistory: [target.sessionId],
    };
    // An open tab keeps its place; a new one goes after the shown session tab.
    const openTabs = previous
      ? state.openTabs.map(candidate => candidate.id === id ? tab : candidate)
      : insertAfterShown(state, tab);
    const panes = reconcilePaneState({ ...state, openTabs, focusedPane: 'primary',
      paneSelections: { ...state.paneSelections, primary: sceneSelection(id) } });
    set({ ...projectPaneState(panes), pendingTabId: null,
      ...pushHistory(state.navHistory, state.navCursor, id),
      navigationMotion: 'instant', navigationSequence: state.navigationSequence + 1,
    });
  },

  resetForPeerSwitch: (restoreContent = false) => {
    navigationRequest++;
    abandonSettingsDraftsForContextSwitch();
    useNavSceneStore.getState().closeNavScene();
    const state = get();
    const contentTabs = state.openTabs.filter(tab => tab.contentId);
    const origin = contentTabs[0]?.contentId
      ? useContentResourceStore.getState().resources[contentTabs[0].contentId]?.scope.surfaceId : undefined;
    if (origin) contentSurfaceTabs.set(origin, { ...projectPaneState(state), openTabs: contentTabs });
    const saved = restoreContent ? contentSurfaceTabs.get(getActiveSurfaceId()) : undefined;
    const restored = saved?.openTabs.filter(tab => tab.contentId && useContentResourceStore.getState().resources[tab.contentId])
      ?? buildDefaultTabs();
    // Session tabs of every device survive the switch; a cross-device open
    // keeps its session in front.
    const held = state.openTabs.find(isHeldSessionTab);
    const sessionTabs = state.openTabs.filter(tab => tab.session);
    const tabs = [...sessionTabs, ...restored.filter(tab => !tab.session && !sessionTabs.some(kept => kept.id === tab.id))];
    // A kept session tab is shown again only through its own activation.
    const base = saved ?? state;
    const unselected = (pane: WorkbenchPane) => {
      const id = selectedScene(base.paneSelections[pane]);
      return id && tabs.some(tab => tab.id === id && tab.session) ? vacantSelection(pane, base.canvasPane) : base.paneSelections[pane];
    };
    const paneSelections = { primary: unselected('primary'), secondary: unselected('secondary') };
    const panes = held
      ? reconcilePaneState({ ...base, openTabs: tabs, focusedPane: 'primary',
        paneSelections: { ...paneSelections, primary: sceneSelection(held.id) } })
      : saved ? reconcilePaneState({ ...saved, openTabs: tabs, paneSelections })
        : createPaneState(tabs, tabs.find(tab => !tab.session)?.id ?? null);
    const activeTabId = focusedScene(panes);
    set({ ...projectPaneState(panes), pendingTabId: null,
      lastWorkbenchTabId: activeTabId && !isGlobalOverlaySceneId(activeTabId) ? activeTabId : null,
      navHistory: activeTabId ? [activeTabId] : [], navCursor: activeTabId ? 0 : -1,
      navigationMotion: 'instant', navigationSequence: state.navigationSequence + 1,
    });
  },
}));


const stopModuleReconciliation = moduleRegistry.subscribe(() => {
  const state = useSceneStore.getState();
  const retired = new Set(state.openTabs.filter(tab => tab.id.startsWith('plugin:') && !getSceneDef(tab.id)).map(tab => tab.id));
  if (!retired.size) return;
  navigationRequest++;
  const panes = reconcilePaneState({ ...state, openTabs: state.openTabs.filter(tab => !retired.has(tab.id)) });
  useSceneStore.setState({ ...projectPaneState(panes), pendingTabId: null, navigationMotion: 'instant',
    navigationSequence: state.navigationSequence + 1,
    navHistory: state.navHistory.filter(id => !retired.has(id)),
    navCursor: state.navHistory.slice(0, state.navCursor + 1).filter(id => !retired.has(id)).length - 1,
  });
});
if (import.meta.hot) import.meta.hot.dispose(stopModuleReconciliation);
/** Tests only: drop every tab, including the session tabs a switch keeps. */
export function resetSceneStoreForTest(): void {
  clearPersistedPinnedSceneTabs();
  restoredPinnedSessionTabIds.clear();
  resetWorkbenchSnapStoreForTest();
  useSceneStore.setState({ openTabs: [], archivedTabs: [], lastWorkbenchTabId: null, paneSelections: { primary: { kind: 'empty' }, secondary: { kind: 'canvas' } } });
  useSceneStore.getState().resetForPeerSwitch();
}

/** Tests only: rehydrate persisted pinned tabs as if the app just restarted. */
export function rehydratePersistedPinnedSceneTabsForTest(): void {
  resetWorkbenchSnapStoreForTest();
  const { tabs, activeId } = buildInitialTabs();
  useSceneStore.setState({
    ...createPaneState(tabs, activeId),
    activeTabId: activeId,
    pendingTabId: null,
    navHistory: activeId ? [activeId] : [],
    navCursor: activeId ? 0 : -1,
    lastWorkbenchTabId: activeId && !isGlobalOverlaySceneId(activeId) ? activeId : null,
    archivedTabs: [],
  });
}

export function registerSessionSceneNavigation(adapter: SessionSceneNavigation): () => void {
  sessionNavigation = adapter;
  return () => {
    if (sessionNavigation === adapter) {
      sessionNavigation = undefined;
      navigationRequest++;
      if (useSceneStore.getState().pendingTabId !== null) useSceneStore.setState({ pendingTabId: null });
    }
  };
}

interface WorkbenchNavigationPlan {
  panes: ScenePaneState;
  reveal?: readonly WorkbenchPane[];
  history?: Pick<SceneState, 'navHistory' | 'navCursor'>;
  motion?: InteractionMotion;
}

function projectPaneState(state: ScenePaneState) {
  return { openTabs: state.openTabs, paneSelections: state.paneSelections,
    focusedPane: state.focusedPane, canvasPane: state.canvasPane, activeTabId: focusedScene(state) };
}

/** One transaction for navigation, history, moves, canvas reveal and close fallback.
 * Plan both panes before guarding drafts or activating a session. Revalidate after
 * every asynchronous boundary; no geometry or content writes precede acceptance.
 */
function navigateWorkbench(build: (state: SceneState) => WorkbenchNavigationPlan | null, options: {
  isCurrent?: () => boolean;
  onCommitted?: () => void;
  guardSettings?: boolean;
  /** Coalesce repeated idempotent UI signals (pointer and focus on one target). */
  coalesceKey?: string;
} = {}): Promise<boolean> {
  if (options.coalesceKey && coalescedNavigation?.key === options.coalesceKey && coalescedNavigation.isCurrent()) {
    return coalescedNavigation.promise;
  }
  if (options.isCurrent?.() === false || !build(useSceneStore.getState())) return Promise.resolve(false);
  const scope = getActiveSurfaceScope();
  const request = ++navigationRequest;
  const adapter = sessionNavigation;
  const ownsRequest = () => request === navigationRequest && adapter === sessionNavigation;
  const isCurrent = () => ownsRequest() && scope.isCurrent() && (options.isCurrent?.() ?? true);
  const run = (draftsApproved = false): Promise<boolean> => {
    if (!isCurrent()) return Promise.resolve(false);
    const previous = useSceneStore.getState();
    const plan = build(previous);
    if (!plan) return Promise.resolve(false);
    const hasSettings = (state: ScenePaneState) => workbenchPanes.some(pane => selectedScene(state.paneSelections[pane]) === 'settings');
    if (options.guardSettings !== false && !draftsApproved && hasSettings(previous) && !hasSettings(plan.panes)) {
      return new Promise((resolve, reject) => {
        let resumed = false;
        let stop: (() => void) | undefined;
        const proceed = () => { resumed = true; stop?.(); run(true).then(resolve, reject); };
        if (!requestAllSettingsDraftsExit(proceed)) {
          const pendingId = getSettingsDraftSnapshot().pendingNavigation?.id;
          stop = subscribeSettingsDrafts(() => {
            if (getSettingsDraftSnapshot().pendingNavigation?.id === pendingId) return;
            stop?.();
            // The registry publishes dismissal just before invoking its commit.
            queueMicrotask(() => { if (!resumed) resolve(false); });
          });
        }
      });
    }
    const session = selectedSessionTab(plan.panes);
    const unchanged = () => isCurrent() && useSceneStore.getState().openTabs === previous.openTabs
      && useSceneStore.getState().paneSelections === previous.paneSelections;
    const commit = () => {
      if (!unchanged()) return false;
      const paneLayout = workbenchPaneLayoutStore.getState();
      if (standaloneSettingsPane(plan.panes.paneSelections, selectWorkbenchPaneHasSession(paneLayout)) === null) {
        paneLayout.revealPanes(plan.reveal ?? [plan.panes.focusedPane]);
      }
      useSceneStore.setState({ ...projectPaneState(plan.panes), ...plan.history, pendingTabId: null,
        navigationMotion: plan.motion ?? getInteractionMotion(), navigationSequence: previous.navigationSequence + 1 });
      options.onCommitted?.();
      return true;
    };
    if (!session?.session || !adapter || (previous.pendingTabId === null && adapter.isActive(session.session))) {
      return Promise.resolve(commit());
    }
    useSceneStore.setState({ pendingTabId: session.id });
    return adapter.activate(session.session, unchanged).then(activated => activated && commit()).finally(() => {
      if (ownsRequest() && useSceneStore.getState().pendingTabId !== null) useSceneStore.setState({ pendingTabId: null });
    });
  };
  const promise = run();
  if (options.coalesceKey) {
    const operation = { key: options.coalesceKey, isCurrent, promise };
    coalescedNavigation = operation;
    const clear = () => { if (coalescedNavigation === operation) coalescedNavigation = undefined; };
    void promise.then(clear, clear);
  }
  return promise;
}

function resolveArchiveTitleSnapshot(tab: SceneTab): string | undefined {
  return tab.titleSnapshot
    ?? (tab.session ? sessionNavigation?.getTitle?.(tab.session) : undefined)
    ?? pinnedTabTitleResolver?.(tab);
}

/**
 * Retire idle ephemeral browse tabs when switching to another workbench scene.
 * Entering a global overlay page preserves the current workbench tab so
 * "Return to sessions" lands back on it; busy/running ephemeral tabs are
 * promoted instead of archived so active work and unread completion stay visible.
 */
function pruneEphemeralTabs(
  panes: ScenePaneState,
  destinationId?: SceneTabId,
): { panes: ScenePaneState; archived: SceneTab[] } {
  if (destinationId && isGlobalOverlaySceneId(destinationId)) {
    return { panes, archived: [] };
  }
  if (!panes.openTabs.some(tab => tab.ephemeral)) {
    return { panes, archived: [] };
  }

  const protectedIds = new Set<SceneTabId>();
  for (const pane of workbenchPanes) {
    const shown = selectedScene(panes.paneSelections[pane]);
    if (shown) protectedIds.add(shown);
  }
  const snap = useWorkbenchSnapStore.getState();
  if (snap.active) {
    for (const member of Object.values(snap.members)) {
      if (member && member !== 'canvas') protectedIds.add(member);
    }
  }

  const archived: SceneTab[] = [];
  const nextTabs: SceneTab[] = [];
  let changed = false;

  for (const tab of panes.openTabs) {
    if (!tab.ephemeral) {
      nextTabs.push(tab);
      continue;
    }
    if (protectedIds.has(tab.id)) {
      nextTabs.push(tab);
      continue;
    }
    const isProtected = Boolean(
      tab.pinned
      || !isClosableScene(tab.id)
      || tab.contentId
      || tab.id.startsWith('spark:')
      || isHeldSessionTab(tab)
      || (tab.session && sessionNavigation?.isBusy?.(tab.session)),
    );
    if (isProtected) {
      const promoted: SceneTab = { ...tab };
      delete promoted.ephemeral;
      nextTabs.push(promoted);
      changed = true;
      continue;
    }
    archived.push(tab);
    changed = true;
  }

  if (!changed) {
    return { panes, archived: [] };
  }
  return {
    panes: reconcilePaneState({ ...panes, openTabs: nextTabs }),
    archived,
  };
}

function recordAutoArchivedTabs(tabs: readonly SceneTab[], excludeId?: SceneTabId): void {
  const currentArchived = useSceneStore.getState().archivedTabs;
  const hasExcludeInArchive = Boolean(excludeId && currentArchived.some(entry => entry.tab.id === excludeId));
  if (!hasExcludeInArchive && tabs.length === 0) return;
  const now = Date.now();
  const filtered = hasExcludeInArchive
    ? currentArchived.filter(entry => entry.tab.id !== excludeId)
    : currentArchived;
  const evictedEntries: ArchivedSceneTab[] = tabs.map(evictedTab => {
    const cleanTab: SceneTab = { ...evictedTab, pinned: false };
    delete cleanTab.ephemeral;
    return {
      tab: cleanTab,
      archivedAt: now,
      reason: 'auto',
      titleSnapshot: resolveArchiveTitleSnapshot(evictedTab),
    };
  });
  useSceneStore.setState({
    archivedTabs: mergeArchivedTabs(filtered, evictedEntries),
  });
}

function openSceneTarget(id: SceneTabId, session?: SessionSceneTarget, options?: SessionSceneOpenOptions): void {
  const previousActiveBeforeOpen = useSceneStore.getState().activeTabId;
  let cappedEvicted: SceneTab[] = [];
  let prunedEphemeral: SceneTab[] = [];
  void navigateWorkbench(state => {
    const existing = state.openTabs.find(tab => tab.id === id);
    if ((!existing || id.startsWith('plugin:')) && !session && (!getSceneDef(id) && !id.startsWith('spark:'))) return null;
    if (!existing && isSessionSceneId(id) && !session) return null;
    const presentation = selectedSessionTab(state);
    const created: SceneTab = {
      ...buildSceneTab(id, Date.now()),
      ...(id.startsWith('plugin:') ? { pane: 'secondary' as const } : {}),
      ...(session && presentation ? { pane: tabPane(presentation) } : {}),
      ...(session && options?.ephemeral ? { ephemeral: true } : {}),
    };
    const source = existing ?? created;
    const nextEphemeral = existing
      ? (options?.ephemeral ? existing.ephemeral : undefined)
      : created.ephemeral;
    const tab: SceneTab = {
      ...(session ? rememberSession(source, session) : source),
      lastUsed: Date.now(),
    };
    if (nextEphemeral) tab.ephemeral = true;
    else delete tab.ephemeral;
    const shown = new Set(workbenchPanes.map(pane => selectedScene(state.paneSelections[pane])).filter((value): value is SceneTabId => Boolean(value)));
    let tabs: SceneTab[];
    cappedEvicted = [];
    prunedEphemeral = [];
    if (existing) {
      tabs = state.openTabs.map(candidate => candidate.id === id ? tab : candidate);
    } else if (session) {
      const capped = capSessionTabs(insertAfterShown(state, tab), id, shown);
      tabs = capped.tabs;
      cappedEvicted = capped.evicted;
    } else {
      tabs = [...state.openTabs, tab];
    }
    let panes = selectSceneInPane({ ...state, openTabs: orderPinnedTabsFirst(tabs) }, id);
    if (options?.revealCanvas) panes = selectCanvasInPane(panes, false);
    if (options?.focus === false) panes = { ...panes, focusedPane: state.focusedPane };
    const pruned = pruneEphemeralTabs(panes, id);
    panes = pruned.panes;
    prunedEphemeral = pruned.archived;
    let history = options?.focus === false ? undefined : pushHistory(state.navHistory, state.navCursor, id);
    if (prunedEphemeral.length > 0) {
      const prunedIds = new Set(prunedEphemeral.map(candidate => candidate.id));
      const baseHistory = history?.navHistory ?? state.navHistory;
      const baseCursor = history?.navCursor ?? state.navCursor;
      const nextNavHistory = baseHistory.filter(entry => !prunedIds.has(entry));
      const nextNavCursor = baseHistory.slice(0, baseCursor + 1).filter(entry => !prunedIds.has(entry)).length - 1;
      history = { navHistory: nextNavHistory, navCursor: nextNavCursor };
    }
    return { panes, reveal: options?.revealCanvas ? workbenchPanes : options?.focus === false ? [] : [panes.focusedPane],
      history };
  }, { isCurrent: options?.isCurrent, onCommitted: () => {
    recordAutoArchivedTabs([...prunedEphemeral, ...cappedEvicted], id);
    if (options?.focus !== false) {
      const isGlobal = isGlobalOverlaySceneId(id);
      const snap = useWorkbenchSnapStore.getState();
      if (isGlobal) {
        if (previousActiveBeforeOpen && !isGlobalOverlaySceneId(previousActiveBeforeOpen)) {
          useSceneStore.setState({ lastWorkbenchTabId: previousActiveBeforeOpen });
        }
        if (snap.active) {
          snap.suspendForGlobalPage();
        }
      } else {
        useSceneStore.setState({ lastWorkbenchTabId: id });
        if (snap.suspendedForGlobalPage) {
          snap.resumeFromGlobalPage();
        }
        const liveSnap = useWorkbenchSnapStore.getState();
        if (liveSnap.active) {
          const alreadyFocused = liveSnap.focusMember(id);
          if (!alreadyFocused) {
            const totalCells = snapCellCount(liveSnap.template);
            let targetCell = liveSnap.focusedCell;
            for (let cell = 0; cell < totalCells; cell++) {
              if (!liveSnap.members[cell]) {
                targetCell = cell;
                break;
              }
            }
            liveSnap.placeMemberInCell(id, targetCell);
          }
        }
      }
    }
    const navSceneId = resolveNavSceneId(id);
    if (navSceneId && options?.focus !== false) useNavSceneStore.getState().openNavScene(navSceneId);
    options?.onActivated?.();
  } });
}

/** A new session tab opens next to the session tab its pane shows, else last. */
function insertAfterShown(state: ScenePaneState, tab: SceneTab): SceneTab[] {
  const shownId = selectedScene(state.paneSelections[tab.pane ?? state.focusedPane]);
  const index = shownId ? state.openTabs.findIndex(candidate => candidate.id === shownId && candidate.session) : -1;
  if (index < 0) return [...state.openTabs, tab];
  return [...state.openTabs.slice(0, index + 1), tab, ...state.openTabs.slice(index + 1)];
}

function navigateHistory(direction: -1 | 1): void {
  let prunedEphemeral: SceneTab[] = [];
  void navigateWorkbench(state => {
    prunedEphemeral = [];
    for (let i = state.navCursor + direction; i >= 0 && i < state.navHistory.length; i += direction) {
      const id = state.navHistory[i];
      if (!state.openTabs.some(tab => tab.id === id)) continue;
      const basePanes = selectSceneInPane({ ...state,
        openTabs: state.openTabs.map(tab => tab.id === id ? { ...tab, lastUsed: Date.now() } : tab) }, id);
      const pruned = pruneEphemeralTabs(basePanes, id);
      prunedEphemeral = pruned.archived;
      const prunedIds = new Set(prunedEphemeral.map(candidate => candidate.id));
      const navHistory = prunedIds.size > 0
        ? state.navHistory.filter(entry => !prunedIds.has(entry))
        : state.navHistory;
      const navCursor = prunedIds.size > 0
        ? state.navHistory.slice(0, i + 1).filter(entry => !prunedIds.has(entry)).length - 1
        : i;
      return { panes: pruned.panes, history: { navHistory, navCursor } };
    }
    return null;
  }, { onCommitted: () => {
    recordAutoArchivedTabs(prunedEphemeral);
  } });
}

/** The renderer/chrome use the scene kind; tabs/history use resource identity. */
export function selectActiveSceneId(state: SceneState): SceneTabId | null {
  return state.activeTabId ? getSceneViewId(state.activeTabId) : null;
}

/**
 * Resolve which underlying workspace tab stays visibly painted behind the
 * dimmed floating Settings modal overlay.
 */
export function resolveSettingsModalBackdropTabId(
  state: Pick<SceneState, 'openTabs' | 'navHistory' | 'navCursor' | 'lastWorkbenchTabId'>,
): SceneTabId | null {
  const openIds = new Set(state.openTabs.map(tab => tab.id));
  for (let i = state.navCursor - 1; i >= 0; i--) {
    const candidate = state.navHistory[i];
    if (candidate && candidate !== 'settings' && openIds.has(candidate)) {
      return candidate;
    }
  }
  if (
    state.lastWorkbenchTabId
    && state.lastWorkbenchTabId !== 'settings'
    && openIds.has(state.lastWorkbenchTabId)
  ) {
    return state.lastWorkbenchTabId;
  }
  return [...state.openTabs]
    .filter(tab => tab.id !== 'settings')
    .sort((a, b) => b.lastUsed - a.lastUsed)[0]?.id ?? null;
}

/**
 * Dismiss the floating Settings modal cleanly back to the previous scene,
 * honoring any unsaved settings draft exit guard first.
 */
export function dismissSettingsModal(): void {
  const snap = useWorkbenchSnapStore.getState();
  if (snap.suspendedForGlobalPage) {
    requestAllSettingsDraftsExit(() => {
      const scenes = useSceneStore.getState();
      scenes.returnToWorkbench();
      if (useSceneStore.getState().activeTabId === 'settings') {
        void useSceneStore.getState().closeScene('settings');
      }
    });
    return;
  }
  void useSceneStore.getState().closeScene('settings');
}
/** Whether there's a valid back destination in history. */
export function selectCanGoBack(state: SceneState): boolean {
  const { navHistory, navCursor, openTabs } = state;
  for (let i = navCursor - 1; i >= 0; i--) {
    if (openTabs.some(t => t.id === navHistory[i])) return true;
  }
  return false;
}

/** Whether there's a valid forward destination in history. */
export function selectCanGoForward(state: SceneState): boolean {
  const { navHistory, navCursor, openTabs } = state;
  for (let i = navCursor + 1; i < navHistory.length; i++) {
    if (openTabs.some(t => t.id === navHistory[i])) return true;
  }
  return false;
}

if (typeof window !== 'undefined') {
  const onSceneOpen = (e: Event) => {
    const detail = (e as CustomEvent<{ sceneId: SceneTabId }>).detail;
    const sceneId = detail?.sceneId;
    if (sceneId) {
      useSceneStore.getState().openScene(sceneId);
    }
  };
  window.addEventListener('scene:open', onSceneOpen);
  if (import.meta.hot) import.meta.hot.dispose(() => window.removeEventListener('scene:open', onSceneOpen));
}

// ── Persist user-pinned tabs immediately on every tab state change ────────
{
  let prevOpenTabs = useSceneStore.getState().openTabs;
  const stopPinnedPersistence = useSceneStore.subscribe((state) => {
    if (state.openTabs !== prevOpenTabs) {
      prevOpenTabs = state.openTabs;
      savePersistedPinnedSceneTabs(state.openTabs, pinnedTabTitleResolver);
    }
  });
  if (import.meta.hot) import.meta.hot.dispose(stopPinnedPersistence);
}

// ── Sync right-side scene → left-side nav ─────────────────────────────────
{
  let prev = useSceneStore.getState().activeTabId;
  const stopNavSync = useSceneStore.subscribe((state) => {
    if (state.activeTabId !== prev) {
      prev = state.activeTabId;
      const navSceneId = resolveNavSceneId(state.activeTabId);
      const navStore = useNavSceneStore.getState();
      if (navSceneId) {
        navStore.openNavScene(navSceneId);
      } else if (state.activeTabId === 'settings') {
        // Opening the floating Settings modal preserves whatever sidebar nav was visible underneath.
      } else if (!(navStore.navSceneId === 'file-viewer'
        && (isSessionSceneId(state.activeTabId) || state.activeTabId === 'terminal'
          || state.activeTabId === 'shell' || state.activeTabId === 'git'
          || state.activeTabId?.startsWith('content:') || state.activeTabId === null))) {
        navStore.closeNavScene();
      }
    }
  });
  if (import.meta.hot) import.meta.hot.dispose(stopNavSync);
}

// Resource events update tabs even when their content view has not mounted.
if (typeof window !== 'undefined') {
  const reconcileTerminal = (event: Event) => {
    const { sessionId, newName, surfaceId = getActiveSurfaceId() } = (event as CustomEvent<{ sessionId: string; newName?: string; surfaceId?: string }>).detail ?? {};
    const store = useContentResourceStore.getState();
    for (const resource of Object.values(store.resources)) {
      if (resource.scope.surfaceId !== surfaceId || resource.target.kind !== 'terminal' || resource.target.sessionId !== sessionId) continue;
      if (event.type === 'terminal-session-renamed' && newName) {
        store.update(resource.id, { content: { ...resource.content, title: newName, data: { ...resource.content.data, sessionName: newName } } });
      } else if (event.type === 'terminal-session-destroyed') {
        store.update(resource.id, { content: { ...resource.content, metadata: { ...resource.content.metadata, terminalCloseBehavior: 'detach' } } });
        if (useSceneStore.getState().openTabs.some(tab => tab.contentId === resource.id)) useSceneStore.getState().closeScene(`content:${resource.id}`);
        else store.remove(resource.id);
      }
    }
  };
  window.addEventListener('terminal-session-renamed', reconcileTerminal);
  window.addEventListener('terminal-session-destroyed', reconcileTerminal);
  if (import.meta.hot) import.meta.hot.dispose(() => {
    window.removeEventListener('terminal-session-renamed', reconcileTerminal);
    window.removeEventListener('terminal-session-destroyed', reconcileTerminal);
  });
}
