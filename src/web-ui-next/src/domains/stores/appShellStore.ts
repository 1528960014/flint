import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import {
  daemonEventStream,
  hasDesktopHostBridge,
  type DaemonConnectionState,
  type DaemonEventStream,
} from '@/daemon-sdk';
import type {
  AppShellActions,
  AppShellSnapshot,
  SceneId,
  SettingsTabId,
  ToastItem,
} from '@/domains/contracts/navigation';
import { domainEventBus } from '@/domains/events/domainEventBus';

export const MIN_SIDEBAR_WIDTH = 200;
export const MAX_SIDEBAR_WIDTH = 400;
export const DEFAULT_SIDEBAR_WIDTH = 256;

const SIDEBAR_WIDTH_STORAGE_KEY = 'flint.ui-next.sidebarWidth';
const SIDEBAR_OPEN_STORAGE_KEY = 'flint.ui-next.sidebarOpen';

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function readStoredSidebarWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_SIDEBAR_WIDTH;
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    return clampSidebarWidth(Number(raw));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function readStoredSidebarOpen(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return true;
    const raw = window.localStorage.getItem(SIDEBAR_OPEN_STORAGE_KEY);
    if (raw === null) return true;
    return raw !== 'false';
  } catch {
    return true;
  }
}

function persistLocalItem(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

function detectInitialPlatform(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('mac')) return 'darwin';
  if (ua.includes('win')) return 'win32';
  if (ua.includes('linux')) return 'linux';
  return 'unknown';
}

export interface WindowStatePatch {
  focused?: boolean;
  maximized?: boolean;
  fullscreen?: boolean;
  platform?: string;
}

export interface AppShellStoreState extends AppShellSnapshot, AppShellActions {
  daemonState: DaemonConnectionState;
  daemonDetail: string | null;
  daemonAttempt: number;
  connectionBannerDismissed: boolean;
  toasts: ToastItem[];
  toggleSidebar: () => void;
  toggleSearch: () => void;
  setWindowState: (patch: WindowStatePatch) => void;
  setDaemonConnection: (
    state: DaemonConnectionState,
    detail?: string | null,
    attempt?: number,
  ) => void;
  dismissConnectionBanner: () => void;
  clearToasts: () => void;
  reset: () => void;
}

let toastSequence = 0;

function createInitialState(): Omit<
  AppShellStoreState,
  | keyof AppShellActions
  | 'toggleSidebar'
  | 'toggleSearch'
  | 'setWindowState'
  | 'setDaemonConnection'
  | 'dismissConnectionBanner'
  | 'clearToasts'
  | 'reset'
> {
  return {
    activeSpaceId: null,
    activeScene: 'home',
    sidebarOpen: readStoredSidebarOpen(),
    sidebarWidth: readStoredSidebarWidth(),
    settingsOpen: false,
    activeSettingsTab: 'appearance',
    searchOpen: false,
    windowFocused: true,
    windowMaximized: false,
    windowFullscreen: false,
    platform: detectInitialPlatform(),
    daemonState: hasDesktopHostBridge() ? 'starting' : 'ready',
    daemonDetail: null,
    daemonAttempt: 0,
    connectionBannerDismissed: false,
    toasts: [],
  };
}

export const useAppShellStore = create<AppShellStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...createInitialState(),

    setActiveScene(scene: SceneId) {
      if (scene === 'settings') return get().openSettings();
      if (scene === 'search') return get().setSearchOpen(true);
      if (get().activeScene === scene) return;
      set({ activeScene: scene });
    },

    setActiveSpace(spaceId: string | null) {
      if (get().activeSpaceId === spaceId) return;
      set({ activeSpaceId: spaceId });
    },

    setSidebarOpen(open: boolean) {
      persistLocalItem(SIDEBAR_OPEN_STORAGE_KEY, String(open));
      set({ sidebarOpen: open });
    },

    toggleSidebar() {
      const next = !get().sidebarOpen;
      persistLocalItem(SIDEBAR_OPEN_STORAGE_KEY, String(next));
      set({ sidebarOpen: next });
    },

    setSidebarWidth(width: number) {
      const clamped = clampSidebarWidth(width);
      persistLocalItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
      set({ sidebarWidth: clamped });
    },

    openSettings(tab?: SettingsTabId) {
      set(state => ({
        settingsOpen: true,
        searchOpen: false,
        activeSettingsTab: tab ?? state.activeSettingsTab,
      }));
    },

    closeSettings() {
      set({ settingsOpen: false });
    },

    setSettingsTab(tab: SettingsTabId) {
      set({ activeSettingsTab: tab });
    },

    setSearchOpen(open: boolean) {
      set(state => ({
        searchOpen: open,
        settingsOpen: open ? false : state.settingsOpen,
      }));
    },

    toggleSearch() {
      const next = !get().searchOpen;
      set(state => ({
        searchOpen: next,
        settingsOpen: next ? false : state.settingsOpen,
      }));
    },

    setWindowState(patch: WindowStatePatch) {
      set(state => ({
        windowFocused: patch.focused ?? state.windowFocused,
        windowMaximized: patch.maximized ?? state.windowMaximized,
        windowFullscreen: patch.fullscreen ?? state.windowFullscreen,
        platform: patch.platform ?? state.platform,
      }));
    },

    setDaemonConnection(state: DaemonConnectionState, detail: string | null = null, attempt = 0) {
      set(prev => ({
        daemonState: state,
        daemonDetail: detail,
        daemonAttempt: attempt,
        connectionBannerDismissed:
          state === 'ready' ? false : prev.daemonState !== state ? false : prev.connectionBannerDismissed,
      }));
    },

    dismissConnectionBanner() {
      set({ connectionBannerDismissed: true });
    },

    pushToast(toast: Omit<ToastItem, 'id'>): string {
      const id = `toast-${++toastSequence}`;
      const nextItem: ToastItem = { ...toast, id };
      set(state => ({
        toasts: [...state.toasts.slice(-4), nextItem],
      }));
      return id;
    },

    dismissToast(id: string) {
      set(state => ({
        toasts: state.toasts.filter(item => item.id !== id),
      }));
    },

    clearToasts() {
      set({ toasts: [] });
    },

    reset() {
      toastSequence = 0;
      set({
        activeSpaceId: null,
        activeScene: 'home',
        sidebarOpen: true,
        sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
        settingsOpen: false,
        activeSettingsTab: 'appearance',
        searchOpen: false,
        windowFocused: true,
        windowMaximized: false,
        windowFullscreen: false,
        platform: detectInitialPlatform(),
        daemonState: hasDesktopHostBridge() ? 'starting' : 'ready',
        daemonDetail: null,
        daemonAttempt: 0,
        connectionBannerDismissed: false,
        toasts: [],
      });
    },
  })),
);

/**
 * Connects L1 appShellStore to daemon connection events and controlled domainEventBus
 * messages without introducing cross-store static imports.
 */
export function attachAppShellEventBridge(
  eventStream: DaemonEventStream = daemonEventStream,
): () => void {
  const unsubDaemon = eventStream.onStateChange((state, payload) => {
    useAppShellStore
      .getState()
      .setDaemonConnection(state, payload?.detail ?? null, payload?.attempt ?? 0);
  });

  const unsubSettings = domainEventBus.on('settings:openRequested', payload => {
    useAppShellStore.getState().openSettings(payload.tab);
  });

  const unsubToast = domainEventBus.on('toast:push', payload => {
    useAppShellStore.getState().pushToast(payload);
  });

  const unsubWorkspace = domainEventBus.on('workspace:activated', payload => {
    useAppShellStore.getState().setActiveSpace(payload.workspaceId);
  });

  return () => {
    unsubDaemon();
    unsubSettings();
    unsubToast();
    unsubWorkspace();
  };
}
