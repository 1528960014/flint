import { useEffect } from 'react';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { useSessionCatalogStore } from '@/domains/stores/sessionCatalogStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';
import { selectActiveWorkspace, useWorkspaceStore } from '@/domains/stores/workspaceStore';

export type GlobalShortcutAction =
  | 'toggle-search'
  | 'open-settings'
  | 'toggle-sidebar'
  | 'new-session'
  | 'close-preview';

export interface GlobalShortcutHandlers {
  onNewSession?: () => Promise<void> | void;
  enabled?: boolean;
}

export function matchGlobalShortcut(event: KeyboardEvent): GlobalShortcutAction | null {
  if (event.isComposing || event.altKey) return null;
  const hasPrimaryModifier = event.ctrlKey || event.metaKey;
  if (!hasPrimaryModifier || event.shiftKey) return null;

  const key = event.key.toLowerCase();
  if (key === 'k') return 'toggle-search';
  if (key === ',') return 'open-settings';
  if (key === 'b') return 'toggle-sidebar';
  if (key === 'n') return 'new-session';
  if (key === '\\') return 'close-preview';
  return null;
}

export function useGlobalShortcuts(handlers: GlobalShortcutHandlers = {}): void {
  const { onNewSession, enabled = true } = handlers;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;

    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchGlobalShortcut(event);
      if (!action) return;

      event.preventDefault();

      switch (action) {
        case 'toggle-search':
          useAppShellStore.getState().toggleSearch();
          return;
        case 'open-settings':
          useAppShellStore.getState().openSettings();
          return;
        case 'toggle-sidebar':
          useAppShellStore.getState().toggleSidebar();
          return;
        case 'close-preview':
          if (useWorkbenchLayoutStore.getState().secondaryVisible) {
            useWorkbenchLayoutStore.getState().closeSecondaryPane();
          }
          return;
        case 'new-session':
          if (onNewSession) {
            void onNewSession();
            return;
          }
          {
            const activeWorkspace = selectActiveWorkspace(useWorkspaceStore.getState());
            void useSessionCatalogStore
              .getState()
              .createSession({ workspacePath: activeWorkspace?.rootPath })
              .catch(() => undefined);
          }
          return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled, onNewSession]);
}
