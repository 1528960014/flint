import { useSceneStore } from '@/app/stores/sceneStore';
import { openContentInBestTarget } from '@/shared/services/workbenchContentService';
import type { SparkSurfaceKind } from '@/infrastructure/api/service-api/MiniAppAPI';
import { getMiniAppSceneId } from './miniAppActivity';
import { useMiniAppStore } from './miniAppStore';
import {
  deliverSparkSurfaceAction,
  hasLiveSparkSurfaceDispatcher,
  useSparkSurfaceStore,
} from './sparkSurfaceStore';

export interface OpenSparkTileOptions {
  title?: string;
  focus?: boolean;
  splitView?: boolean;
}

export function resolveSparkDisplayTitle(appId: string, fallback?: string): string {
  if (fallback?.trim()) return fallback.trim();
  const app = useMiniAppStore.getState().apps.find((candidate) => candidate.id === appId);
  return app?.display_name?.trim() || app?.name?.trim() || appId;
}

/**
 * Mount a Spark into a workbench split tile (`surface=tile`), reusing an open
 * session's right-hand AuxPane when available or falling back to a workbench tab.
 */
export function openSparkInTile(appId: string, options: OpenSparkTileOptions = {}): void {
  const title = resolveSparkDisplayTitle(appId, options.title);
  const resourceKey = `spark-tile:${appId}`;
  openContentInBestTarget(
    {
      type: 'spark-tile',
      title,
      data: { appId },
      metadata: {
        duplicateCheckKey: resourceKey,
        sparkId: appId,
        sparkSurface: 'tile',
      },
    },
    {
      resourceKey,
      focus: options.focus ?? true,
      splitView: options.splitView ?? true,
    },
  );
}

export function openSparkInStage(appId: string): void {
  useSceneStore.getState().openScene(getMiniAppSceneId(appId));
}

export function dispatchSparkCommand(
  appId: string,
  action: string,
  options: {
    surface?: SparkSurfaceKind;
    payload?: Record<string, unknown>;
    title?: string;
  } = {},
): void {
  const delivered = deliverSparkSurfaceAction(appId, {
    action,
    payload: options.payload,
  });
  if (delivered || hasLiveSparkSurfaceDispatcher(appId)) {
    return;
  }

  const targetSurface = options.surface ?? 'tile';
  if (targetSurface === 'island' || targetSurface === 'sidebar_widget') {
    useSparkSurfaceStore.getState().setKeepAlive(appId, true, 'command');
    return;
  }
  if (targetSurface === 'stage') {
    openSparkInStage(appId);
    return;
  }
  openSparkInTile(appId, { title: options.title, focus: true });
}
