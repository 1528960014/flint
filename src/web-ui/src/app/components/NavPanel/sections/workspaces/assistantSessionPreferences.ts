import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { i18nService } from '@/infrastructure/i18n';

const CONFIG_PATH = 'app.assistant_default_sessions';
const CACHE_TTL_MS = 30_000;

interface SurfacePreferenceCache {
  supported: boolean;
  map: Record<string, string>;
  updatedAt: number;
}

const cacheBySurfaceKey = new Map<string, SurfacePreferenceCache>();
const inflightReadBySurfaceKey = new Map<string, Promise<SurfacePreferenceCache>>();

function surfaceCacheKey(): string {
  const scope = getActiveSurfaceScope();
  return `${scope.surfaceId}:${scope.epoch}`;
}

function parsePreferences(value: unknown): Record<string, string> | undefined {
  // Missing on older hosts: latest-session navigation remains available, writes do not.
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.values(value).some(sessionId => typeof sessionId !== 'string')) {
    throw new Error(i18nService.t('common:nav.sessions.defaultReadFailed'));
  }
  return value as Record<string, string>;
}

/**
 * Synchronously peek cached assistant default session for the active surface.
 * Returns `null` when no warm cache entry exists yet.
 */
export function peekAssistantDefaultSession(
  workspaceId: string,
): { supported: boolean; sessionId: string | null } | null {
  const cached = cacheBySurfaceKey.get(surfaceCacheKey());
  if (!cached) return null;
  return {
    supported: cached.supported,
    sessionId: cached.supported ? (cached.map[workspaceId] || null) : null,
  };
}

/**
 * Trigger a deduplicated background refresh of assistant default sessions for
 * the current surface so subsequent clicks resolve without waiting on IPC.
 */
export function prefetchAssistantDefaultSession(): void {
  const key = surfaceCacheKey();
  const cached = cacheBySurfaceKey.get(key);
  if (cached && Date.now() - cached.updatedAt < CACHE_TTL_MS) {
    return;
  }
  if (inflightReadBySurfaceKey.has(key)) {
    return;
  }
  const scope = getActiveSurfaceScope();
  const promise = configAPI.getConfig(CONFIG_PATH, { skipRetryOnNotFound: true })
    .then(raw => {
      if (!scope.isCurrent()) {
        return { supported: false, map: {}, updatedAt: 0 };
      }
      const preferences = parsePreferences(raw);
      const entry: SurfacePreferenceCache = {
        supported: preferences !== undefined,
        map: preferences ? { ...preferences } : {},
        updatedAt: Date.now(),
      };
      cacheBySurfaceKey.set(key, entry);
      return entry;
    })
    .catch(() => ({ supported: false, map: {}, updatedAt: 0 }))
    .finally(() => {
      if (inflightReadBySurfaceKey.get(key) === promise) {
        inflightReadBySurfaceKey.delete(key);
      }
    });
  inflightReadBySurfaceKey.set(key, promise);
}

export async function readAssistantDefaultSession(workspaceId: string) {
  const scope = getActiveSurfaceScope();
  const key = `${scope.surfaceId}:${scope.epoch}`;
  // Read the host each time so another controller's selection is observed.
  const preferences = parsePreferences(await configAPI.getConfig(CONFIG_PATH, { skipRetryOnNotFound: true }));
  scope.assertCurrent('read assistant default session');
  cacheBySurfaceKey.set(key, {
    supported: preferences !== undefined,
    map: preferences ? { ...preferences } : {},
    updatedAt: Date.now(),
  });
  return { supported: preferences !== undefined, sessionId: preferences?.[workspaceId] || null };
}

export async function saveAssistantDefaultSession(workspaceId: string, sessionId: string | null): Promise<void> {
  const scope = getActiveSurfaceScope();
  const key = `${scope.surfaceId}:${scope.epoch}`;
  let savedMap: Record<string, string> | null = null;
  await configManager.updateConfig<Record<string, string>>(CONFIG_PATH, value => {
    const preferences = parsePreferences(value);
    if (!preferences) throw new Error(i18nService.t('common:nav.sessions.defaultUnsupported'));
    const next = { ...preferences };
    if (sessionId) next[workspaceId] = sessionId;
    else delete next[workspaceId];
    savedMap = next;
    return next;
  });
  if (scope.isCurrent() && savedMap) {
    cacheBySurfaceKey.set(key, {
      supported: true,
      map: savedMap,
      updatedAt: Date.now(),
    });
  }
}
