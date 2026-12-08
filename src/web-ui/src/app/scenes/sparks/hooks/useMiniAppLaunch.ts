import { useState } from 'react';
import { useSceneStore } from '@/app/stores/sceneStore';
import { getActiveSurfaceScope, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { getMiniAppSceneId } from '../miniAppActivity';
import { isMiniAppClosing } from '../miniAppLifecycle';
import { useSparkLibraryPrefsStore } from '../sparkLibraryPrefsStore';

export function useMiniAppLaunch() {
  const [scope] = useState(getActiveSurfaceScope);
  const supported = isDesktopRuntime() && scope.surfaceId === LOCAL_SURFACE_ID;

  const openApp = async (appId: string, _kind?: 'tab' | 'window', _icon?: string, _anchor?: unknown) => {
    if (!scope.isCurrent() || isMiniAppClosing(appId, scope)) return;
    useSparkLibraryPrefsStore.getState().recordOpened(scope.surfaceId, appId);
    useSceneStore.getState().openScene(getMiniAppSceneId(appId));
  };

  return {
    supported,
    busyAppIds: [] as string[],
    transfer: null as null | { appId: string; kind: 'tab'; workspacePath: string | null; anchor?: unknown },
    openApp,
    cancelTransfer: () => undefined,
    confirmTransfer: () => Promise.resolve(),
  };
}
