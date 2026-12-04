import { useMiniAppNavigation } from './miniAppNavigationStore';

/**
 * Spark pinning stays strictly inside the Spark library ("Pinned Sparks" section)
 * and never injects top-level shortcuts into the primary left navigation bar.
 */
export function useSparkLibraryPin(appId: string) {
  const { pinnedAppIds, setPinned } = useMiniAppNavigation();
  const pinned = pinnedAppIds.includes(appId);
  const toggle = () => setPinned(appId, !pinned);
  return { pinned, toggle };
}
