import { useEffect } from 'react';
import { useSceneStore } from '@/app/stores/sceneStore';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { byId } from '../catalog/catalog';
import { useSettingsStore } from '../settingsStore';

export const SETTINGS_OPEN_EVENT = 'flint://settings-open';

interface SettingsOpenPayload {
  row_id?: string;
  rowId?: string;
}

/**
 * Navigates Settings Center straight to a catalog row (opening the modal if closed)
 * so `useRowFocus` scrolls to it and flashes highlight briefly.
 */
export function navigateToSettingsRow(rowId: string): boolean {
  const id = rowId.trim();
  if (!id) return false;
  const entry = byId.get(id);
  if (!entry) return false;
  useSceneStore.getState().openScene('settings');
  useSettingsStore.getState().openDestination(
    { pageId: entry.pageId, sectionId: entry.sectionId, viewId: entry.viewId },
    'instant',
    { rowId: entry.id, flash: true, ...(entry.subPage ? { subPage: entry.subPage } : {}) },
  );
  return true;
}

/** Subscribes to AI `settings_open` (`flint://settings-open`) events safely across hosts/tests. */
export function useSettingsOpenEventListener(): void {
  useEffect(() => {
    const listen = (api as unknown as {
      listen?: <T>(event: string, cb: (payload: T) => void) => Promise<() => void> | (() => void);
    }).listen;
    if (typeof listen !== 'function') return;
    let active = true;
    let unlisten: (() => void) | undefined;
    try {
      const result = listen<SettingsOpenPayload>(SETTINGS_OPEN_EVENT, payload => {
        if (!active) return;
        const rowId = payload?.row_id ?? payload?.rowId;
        if (typeof rowId === 'string') navigateToSettingsRow(rowId);
      });
      if (typeof result === 'function') {
        unlisten = result;
      } else if (result && typeof result.then === 'function') {
        void result.then(fn => {
          if (active && typeof fn === 'function') unlisten = fn;
          else if (typeof fn === 'function') fn();
        }).catch(() => undefined);
      }
    } catch {
      // Ignore hosts without event subscription support.
    }
    return () => {
      active = false;
      try { unlisten?.(); } catch { /* noop */ }
    };
  }, []);
}
