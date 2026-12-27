import { useCallback, useEffect, useRef, useState } from 'react';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { compose, home, isHub, type Location, type Page } from '../catalog/pagesComposer';
import { useSettingsStore } from '../settingsStore';
import { preloadSettingsPage } from '../settingsRegistry';
import type { SettingsDestination } from '../settingsTypes';
import type { CatalogRow } from '../catalog/catalog';

export function useRoute() {
  const { activePageId, activeSectionId, activeViewId, location } = useSettingsStore();
  return compose({ pageId: activePageId, sectionId: activeSectionId ?? undefined, viewId: activeViewId ?? undefined }, location);
}

export function openHome(page: Page, restore?: string) {
  useSettingsStore.getState().openDestination(home(page), 'instant', {
    hub: isHub(page), ...(restore && { restore: true, rowId: restore }),
  });
}

export function openEntry(entry: CatalogRow) {
  const { pageId, sectionId, viewId, subPage } = entry;
  useSettingsStore.getState().openDestination({ pageId, sectionId, viewId }, 'instant', {
    rowId: entry.id, ...(subPage && { subPage }),
  });
}

// Shared ticket makes a newer search click supersede an earlier sidebar preload.
let ticket = 0;
export function useActivation(onNavigate?: () => void) {
  const [pending, setPending] = useState<string>();
  const timer = useRef<number>();
  const own = useRef(0);
  useEffect(() => () => { window.clearTimeout(timer.current); own.current = 0; }, []);
  const activate = useCallback((destination: SettingsDestination, location: Location, key: string) => {
    const id = ++ticket;
    own.current = id;
    const scope = getActiveSurfaceScope();
    const { navigationRequestId, searchQuery } = useSettingsStore.getState();
    const motion = getInteractionMotion();
    setPending(key);
    window.clearTimeout(timer.current);
    const commit = () => {
      if (own.current !== id) return;
      own.current = 0;
      window.clearTimeout(timer.current);
      setPending(undefined);
      const current = useSettingsStore.getState();
      if (ticket !== id || !scope.isCurrent() || current.navigationRequestId !== navigationRequestId
        || current.searchQuery !== searchQuery) return;
      onNavigate?.();
      current.openDestination(destination, motion, location);
    };
    timer.current = window.setTimeout(commit, 180);
    void preloadSettingsPage(destination.pageId).then(commit, commit);
  }, [onNavigate]);
  return { pending, activate };
}
