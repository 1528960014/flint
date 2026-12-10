import { useEffect } from 'react';
import { useDraftGuardPrompt } from '@/domains/draftGuard';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { createWorkspaceChat } from '@/domains/createWorkspaceChat';
import { useSettingsConfigStore } from '@/domains/stores/settingsConfigStore';
import { useWorkbenchLayoutStore } from '@/domains/stores/workbenchLayoutStore';

export type GlobalShortcutAction =
  | 'toggle-search'
  | 'open-settings'
  | 'toggle-sidebar'
  | 'new-session'
  | 'close-preview';

export interface GlobalShortcutHandlers {
  onToggleSidebar?: () => void;
  onNewSession?: () => Promise<void> | void;
  enabled?: boolean;
}

export function matchGlobalShortcut(event: KeyboardEvent): GlobalShortcutAction | null {
  if (event.isComposing || event.keyCode === 229 || event.repeat || event.altKey) return null;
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
  const { onNewSession = createWorkspaceChat, onToggleSidebar, enabled = true } = handlers;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;

    const onKeyDown = (event: KeyboardEvent) => {
      const action = matchGlobalShortcut(event);
      if (!action || event.defaultPrevented) return;

      event.preventDefault();
      if (useDraftGuardPrompt.getState().prompt) return;
      if (useAppShellStore.getState().settingsOpen && useSettingsConfigStore.getState().hasDirtySections()) return;

      switch (action) {
        case 'toggle-search':
          useAppShellStore.getState().toggleSearch();
          return;
        case 'open-settings':
          useAppShellStore.getState().openSettings();
          return;
        case 'toggle-sidebar':
          (onToggleSidebar ?? useAppShellStore.getState().toggleSidebar)();
          return;
        case 'close-preview':
          if (useWorkbenchLayoutStore.getState().secondaryVisible) {
            useWorkbenchLayoutStore.getState().closeSecondaryPane();
          }
          return;
        case 'new-session':
          void onNewSession();
          return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled, onNewSession, onToggleSidebar]);
}
