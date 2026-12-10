import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useSceneStore } from '@/app/stores/sceneStore';
import { isInternalRuntimeSessionId } from './sessionCatalogVisibility';

/** A restored pin can predate the catalog and stay on screen while its
 * workspace is offline. Only a reserved runtime ID is sufficient evidence to
 * retire that tab without hydration. Close references, never sessions.
 */
export async function retireInternalSessionTabs(): Promise<void> {
  const scope = getActiveSurfaceScope();
  const { openTabs, activeTabId } = useSceneStore.getState();
  const stale = openTabs.filter(tab => tab.session?.surfaceId === scope.surfaceId
    && isInternalRuntimeSessionId(tab.session.sessionId));
  // Don't let closing the shown tab select another stale one as its fallback.
  stale.sort((a, b) => Number(a.id === activeTabId) - Number(b.id === activeTabId));
  for (const tab of stale) {
    if (!scope.isCurrent()) return;
    await useSceneStore.getState().closeScene(tab.id);
  }
}
