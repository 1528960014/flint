/**
 * Persistence for user-pinned SceneBar tabs across restarts / unexpected exits.
 *
 * Only explicitly pinned tabs (`pinned === true`) are persisted so restarting
 * Flint restores pinned tabs cleanly without reviving transient/unpinned clutter.
 */

import {
  getSessionSceneTabId,
  isSessionSceneId,
  type SceneTab,
  type SceneTabId,
  type SessionSceneTarget,
} from '../components/SceneBar/types';

export const PINNED_SCENE_TABS_STORAGE_KEY = 'flint-pinned-scene-tabs:v1';

interface PersistedPinnedSceneTabV1 {
  id: SceneTabId;
  pane?: 'primary' | 'secondary';
  session?: SessionSceneTarget;
  titleSnapshot?: string;
  lastUsed: number;
}

interface PersistedPinnedSceneTabsPayloadV1 {
  version: 1;
  tabs: PersistedPinnedSceneTabV1[];
}

function getStorage(): Storage | null {
  try {
    const storage = typeof window !== 'undefined'
      ? window.localStorage
      : (globalThis as { localStorage?: Storage }).localStorage;
    return storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function'
      ? storage
      : null;
  } catch {
    return null;
  }
}

export function isPersistablePinnedSceneTab(tab: SceneTab): boolean {
  if (tab.pinned !== true) return false;
  if (tab.contentId || tab.id.startsWith('content:') || tab.id.startsWith('plugin:')) {
    return false;
  }
  if (isSessionSceneId(tab.id)) {
    return Boolean(
      tab.session
      && typeof tab.session.surfaceId === 'string'
      && tab.session.surfaceId.length > 0
      && typeof tab.session.workspaceKey === 'string'
      && tab.session.workspaceKey.length > 0
      && typeof tab.session.sessionId === 'string'
      && tab.session.sessionId.length > 0,
    );
  }
  return true;
}

function sanitizeSessionTarget(raw: unknown): SessionSceneTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<SessionSceneTarget>;
  if (
    typeof candidate.surfaceId !== 'string' || !candidate.surfaceId
    || typeof candidate.workspaceKey !== 'string' || !candidate.workspaceKey
    || typeof candidate.sessionId !== 'string' || !candidate.sessionId
  ) {
    return undefined;
  }
  return {
    surfaceId: candidate.surfaceId,
    workspaceKey: candidate.workspaceKey,
    sessionId: candidate.sessionId,
  };
}

export function loadPersistedPinnedSceneTabs(): SceneTab[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(PINNED_SCENE_TABS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as Partial<PersistedPinnedSceneTabsPayloadV1> | null;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.tabs)) {
      return [];
    }
    const seen = new Set<SceneTabId>();
    const restored: SceneTab[] = [];
    for (const entry of parsed.tabs) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) {
        continue;
      }
      const rawId = entry.id as SceneTabId;
      if (rawId.startsWith('content:') || rawId.startsWith('plugin:')) {
        continue;
      }
      let id = rawId;
      let session: SessionSceneTarget | undefined;
      if (isSessionSceneId(rawId)) {
        session = sanitizeSessionTarget(entry.session);
        if (!session) continue;
        id = getSessionSceneTabId(session);
      }
      if (seen.has(id)) continue;
      seen.add(id);
      const pane = entry.pane === 'secondary' ? 'secondary' : entry.pane === 'primary' ? 'primary' : undefined;
      const titleSnapshot = typeof entry.titleSnapshot === 'string' && entry.titleSnapshot.trim().length > 0
        ? entry.titleSnapshot.trim()
        : undefined;
      const lastUsed = typeof entry.lastUsed === 'number' && Number.isFinite(entry.lastUsed)
        ? entry.lastUsed
        : Date.now();
      restored.push({
        id,
        ...(pane ? { pane } : {}),
        ...(session ? { session, sessionHistory: [session.sessionId] } : {}),
        ...(titleSnapshot ? { titleSnapshot } : {}),
        pinned: true,
        lastUsed,
      });
    }
    return restored;
  } catch {
    return [];
  }
}

export function serializePinnedSceneTabs(
  tabs: readonly SceneTab[],
  resolveTitle?: (tab: SceneTab) => string | undefined,
): string {
  const persisted: PersistedPinnedSceneTabV1[] = [];
  for (const tab of tabs) {
    if (!isPersistablePinnedSceneTab(tab)) continue;
    const resolvedTitle = resolveTitle?.(tab)?.trim();
    const titleSnapshot = resolvedTitle || tab.titleSnapshot?.trim() || undefined;
    persisted.push({
      id: tab.id,
      ...(tab.pane ? { pane: tab.pane } : {}),
      ...(tab.session ? { session: tab.session } : {}),
      ...(titleSnapshot ? { titleSnapshot } : {}),
      lastUsed: tab.lastUsed,
    });
  }
  const payload: PersistedPinnedSceneTabsPayloadV1 = {
    version: 1,
    tabs: persisted,
  };
  return JSON.stringify(payload);
}

let lastWrittenSerialized: string | null = null;

export function savePersistedPinnedSceneTabs(
  tabs: readonly SceneTab[],
  resolveTitle?: (tab: SceneTab) => string | undefined,
): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const serialized = serializePinnedSceneTabs(tabs, resolveTitle);
    if (serialized === lastWrittenSerialized) return;
    if (serialized === '{"version":1,"tabs":[]}') {
      storage.removeItem(PINNED_SCENE_TABS_STORAGE_KEY);
    } else {
      storage.setItem(PINNED_SCENE_TABS_STORAGE_KEY, serialized);
    }
    lastWrittenSerialized = serialized;
  } catch {
    // Storage quota / private mode errors should never disrupt tab operations.
  }
}

export function clearPersistedPinnedSceneTabs(): void {
  lastWrittenSerialized = null;
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(PINNED_SCENE_TABS_STORAGE_KEY);
  } catch {
    // Best-effort cleanup for tests/reset.
  }
}
