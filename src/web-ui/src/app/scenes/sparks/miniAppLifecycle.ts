import { getActiveSurfaceScope, isSurfaceChangedError, type SurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import { createLogger } from '@/shared/utils/logger';
import { useMiniAppStore } from './miniAppStore';
import { pickLocalizedString } from './utils/pickLocalizedString';
import { useSparkSurfaceStore } from './sparkSurfaceStore';
import { useSparkPortalStore } from './sparkPortalStore';
import { closeSparkPipWindow } from './sparkPipClient';

export function cleanupSparkSurfaces(appId: string): void {
  const store = useSparkSurfaceStore.getState();
  const shouldClosePip = store.pip?.appId === appId;
  store.clearAppSurfaces(appId);
  useSparkPortalStore.getState().clearAppSlots(appId);
  if (shouldClosePip) {
    void closeSparkPipWindow().catch(() => {});
  }
}

const log = createLogger('SparkLifecycle');
const closing = new Map<string, { scope: SurfaceScope; request: Promise<void> }>();
const operations = new Map<string, Set<Promise<void>>>();
const streams = new Map<string, Set<string>>();

export function isMiniAppClosing(appId: string, scope = getActiveSurfaceScope()): boolean {
  return closing.get(scope.key(appId))?.scope.epoch === scope.epoch;
}

/** Drain already accepted start requests before stopping their worker/Agent. */
export function beginMiniAppOperation(appId: string, scope: SurfaceScope): () => void {
  scope.assertCurrent('start Spark operation');
  if (isMiniAppClosing(appId, scope)) throw new Error('Spark is closing');
  const key = scope.key(appId);
  const pending = operations.get(key) ?? new Set<Promise<void>>();
  let finish!: () => void;
  const operation = new Promise<void>(resolve => { finish = resolve; });
  pending.add(operation);
  operations.set(key, pending);
  return () => {
    finish();
    pending.delete(operation);
    if (!pending.size && operations.get(key) === pending) operations.delete(key);
  };
}

export function trackMiniAppStream(appId: string, streamId: string, scope: SurfaceScope, active: boolean): void {
  const key = scope.key(appId);
  const current = streams.get(key) ?? new Set<string>();
  if (active) current.add(streamId);
  else current.delete(streamId);
  if (current.size) streams.set(key, current);
  else streams.delete(key);
}

/** Explicit tab closure only. Unmount, refresh and device switches never call this. */
export function requestMiniAppClose(appId: string, closeView: () => void | Promise<void>): Promise<void> {
  const scope = getActiveSurfaceScope();
  const key = scope.key(appId);
  const existing = closing.get(key);
  if (existing?.scope.epoch === scope.epoch) return existing.request;
  const app = useMiniAppStore.getState().apps.find(candidate => candidate.id === appId);
  const request = Promise.resolve().then(async () => {
    await Promise.all(operations.get(key) ?? []);
    scope.assertCurrent('close Spark');
    if (!app) streams.delete(key);
    for (const streamId of streams.get(key) ?? []) {
      await sparkAPI.aiCancel(appId, streamId);
      scope.assertCurrent('cancel Spark stream');
      trackMiniAppStream(appId, streamId, scope, false);
    }
    if (app?.permissions?.agent?.enabled) {
      await sparkAPI.agentCancelStaleRuns(appId);
      scope.assertCurrent('stop Spark Agent');
    }
    if ((app && app.permissions?.node?.enabled !== false) || useMiniAppStore.getState().runningWorkerIds.includes(appId)) {
      await sparkAPI.workerStop(appId);
      scope.assertCurrent('stop Spark worker');
      useMiniAppStore.getState().markWorkerStopped(appId);
    }
    await closeView();
    scope.assertCurrent('close Spark view');
    cleanupSparkSurfaces(appId);
    const claim = useMiniAppStore.getState().composerClaims[appId];
    if (claim?.surfaceId === scope.surfaceId) useMiniAppStore.getState().releaseComposer(appId, claim.token);
  }).catch(async error => {
    if (isSurfaceChangedError(error) || !scope.isCurrent()) return;
    log.error('Failed to close Spark', { appId, error });
    const { i18nService } = await import('@/infrastructure/i18n');
    const { notificationService } = await import('@/shared/notification-system');
    await i18nService.loadNamespace('scenes/spark');
    if (!scope.isCurrent()) return;
    const t = i18nService.getI18nInstance().getFixedT(null, 'scenes/spark');
    notificationService.error(t('stopFailed', {
      name: app ? pickLocalizedString(app, i18nService.getCurrentLocale(), 'name') : appId,
      error: String(error instanceof Error ? error.message : error),
    }));
  }).finally(() => { if (closing.get(key)?.request === request) closing.delete(key); });
  closing.set(key, { scope, request });
  return request;
}
