import { create } from 'zustand';
import type { SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';

export type SparkPipCorner = 'tl' | 'tr' | 'bl' | 'br';

export interface SparkSurfaceActionButton {
  id: string;
  label: string;
  icon?: 'play' | 'pause' | 'prev' | 'next' | 'reset' | 'pip' | 'open' | 'close';
  primary?: boolean;
}

export interface SparkIslandProjection {
  appId: string;
  title: string;
  subtitle?: string;
  lyricLine?: string;
  coverUrl?: string;
  accentHex?: string;
  playing?: boolean;
  progress?: number;
  timeText?: string;
  spectrum?: number[];
  actions?: SparkSurfaceActionButton[];
  collapsed?: boolean;
  updatedAt: number;
}

export interface SparkSidebarWidgetProjection {
  appId: string;
  title: string;
  subtitle?: string;
  lyricLine?: string;
  coverUrl?: string;
  accentHex?: string;
  playing?: boolean;
  progress?: number;
  spectrum?: number[];
  primaryAction?: SparkSurfaceActionButton;
  updatedAt: number;
}

export interface SparkPipProjection {
  appId: string;
  title: string;
  url?: string;
  corner: SparkPipCorner;
  visible: boolean;
  updatedAt: number;
}

export interface SparkKeepAliveEntry {
  appId: string;
  reason: string;
  activatedAt: number;
}

export interface SparkSurfaceActionEvent {
  action: string;
  payload?: Record<string, unknown>;
}

export type SparkSurfaceDispatcher = (event: SparkSurfaceActionEvent) => void;

interface QueuedCommand extends SparkSurfaceActionEvent {
  issuedAt: number;
}

const MAX_SPECTRUM_BARS = 12;
const MAX_PENDING_COMMANDS_PER_APP = 10;
export const MAX_KEEP_ALIVE_APPS = 4;

function sanitizeSpectrum(values?: number[]): number[] | undefined {
  if (!Array.isArray(values)) return undefined;
  return values
    .slice(0, MAX_SPECTRUM_BARS)
    .map((v) => {
      const n = Number(v);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(1, n > 1 ? n / 100 : n));
    });
}

const SAFE_ACCENT_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

function sanitizeAccentHex(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_ACCENT_HEX_RE.test(trimmed) ? trimmed : undefined;
}

// 仅放行安全图片 URL（本地回环代理、HTTPS 或内联图片 data URI），杜绝 javascript: 注入。
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_COVER_URL_LEN = 262_144;

export function sanitizeSafeCoverUrl(value?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_COVER_URL_LEN) return undefined;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return undefined;
    if (parsed.protocol === 'https:') return parsed.toString();
    if (
      parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
    ) {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function sanitizeProgress(value?: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.min(1, value));
}
// Keep non-serializable live frame dispatchers outside reactive state.
const liveDispatchers = new Map<string, Set<SparkSurfaceDispatcher>>();

export interface SparkSurfaceState {
  island: SparkIslandProjection | null;
  sidebarWidget: SparkSidebarWidgetProjection | null;
  pip: SparkPipProjection | null;
  keepAliveApps: Record<string, SparkKeepAliveEntry>;
  visibleSurfaceCounts: Record<string, number>;
  dismissedIslandApps: Record<string, true>;
  dismissedSidebarApps: Record<string, true>;
  pendingCommands: Record<string, QueuedCommand[]>;
  updateIsland: (
    appId: string,
    patch: Omit<SparkIslandProjection, 'appId' | 'updatedAt'>,
  ) => void;
  setIslandCollapsed: (collapsed: boolean) => void;
  clearIsland: (appId?: string) => void;
  dismissIsland: (appId: string) => void;
  updateSidebarWidget: (
    appId: string,
    patch: Omit<SparkSidebarWidgetProjection, 'appId' | 'updatedAt'>,
  ) => void;
  clearSidebarWidget: (appId?: string) => void;
  dismissSidebarWidget: (appId: string) => void;
  setPipState: (pip: Omit<SparkPipProjection, 'updatedAt'> | null) => void;
  setKeepAlive: (appId: string, enabled: boolean, reason?: string) => void;
  registerVisibleSurface: (appId: string) => () => void;
  enqueueCommand: (appId: string, event: SparkSurfaceActionEvent) => void;
  drainPendingCommands: (appId: string) => QueuedCommand[];
  clearAppSurfaces: (appId: string) => void;
  resetAll: () => void;
}

export const useSparkSurfaceStore = create<SparkSurfaceState>((set, get) => ({
  island: null,
  sidebarWidget: null,
  pip: null,
  keepAliveApps: {},
  visibleSurfaceCounts: {},
  dismissedIslandApps: {},
  dismissedSidebarApps: {},
  pendingCommands: {},

  updateIsland: (appId, patch) =>
    set((state) => {
      if (state.dismissedIslandApps[appId]) return state;
      const prev = state.island?.appId === appId ? state.island : undefined;
      return {
        island: {
          ...(prev ?? {}),
          ...patch,
          appId,
          title: String(patch.title || prev?.title || appId).slice(0, 80),
          subtitle: patch.subtitle !== undefined ? String(patch.subtitle).slice(0, 120) : prev?.subtitle,
          lyricLine: patch.lyricLine !== undefined ? String(patch.lyricLine).slice(0, 120) : prev?.lyricLine,
          coverUrl:
            patch.coverUrl !== undefined
              ? (patch.coverUrl ? sanitizeSafeCoverUrl(patch.coverUrl) : undefined)
              : prev?.coverUrl,
          accentHex: patch.accentHex !== undefined ? sanitizeAccentHex(patch.accentHex) : prev?.accentHex,
          progress: patch.progress !== undefined ? sanitizeProgress(patch.progress) : prev?.progress,
          spectrum: patch.spectrum !== undefined ? sanitizeSpectrum(patch.spectrum) : prev?.spectrum,
          collapsed: patch.collapsed ?? (prev ? prev.collapsed : false),
          updatedAt: Date.now(),
        },
      };
    }),

  setIslandCollapsed: (collapsed) =>
    set((state) => (state.island ? { island: { ...state.island, collapsed } } : state)),

  clearIsland: (appId) =>
    set((state) => {
      const nextDismissed = { ...state.dismissedIslandApps };
      if (appId) delete nextDismissed[appId];
      else if (state.island) delete nextDismissed[state.island.appId];
      if (!state.island) {
        return appId && state.dismissedIslandApps[appId]
          ? { dismissedIslandApps: nextDismissed }
          : state;
      }
      if (appId && state.island.appId !== appId) {
        return state.dismissedIslandApps[appId]
          ? { dismissedIslandApps: nextDismissed }
          : state;
      }
      return { island: null, dismissedIslandApps: nextDismissed };
    }),

  dismissIsland: (appId) =>
    set((state) => {
      const nextIsland = state.island?.appId === appId ? null : state.island;
      const stillHasSidebar = state.sidebarWidget?.appId === appId;
      const nextKeepAlive = { ...state.keepAliveApps };
      if (!stillHasSidebar) {
        delete nextKeepAlive[appId];
      }
      return {
        island: nextIsland,
        keepAliveApps: nextKeepAlive,
        dismissedIslandApps: { ...state.dismissedIslandApps, [appId]: true },
      };
    }),

  updateSidebarWidget: (appId, patch) =>
    set((state) => {
      if (state.dismissedSidebarApps[appId]) return state;
      const prev = state.sidebarWidget?.appId === appId ? state.sidebarWidget : undefined;
      return {
        sidebarWidget: {
          ...(prev ?? {}),
          ...patch,
          appId,
          title: String(patch.title || prev?.title || appId).slice(0, 80),
          subtitle: patch.subtitle !== undefined ? String(patch.subtitle).slice(0, 100) : prev?.subtitle,
          lyricLine: patch.lyricLine !== undefined ? String(patch.lyricLine).slice(0, 100) : prev?.lyricLine,
          coverUrl:
            patch.coverUrl !== undefined
              ? (patch.coverUrl ? sanitizeSafeCoverUrl(patch.coverUrl) : undefined)
              : prev?.coverUrl,
          accentHex: patch.accentHex !== undefined ? sanitizeAccentHex(patch.accentHex) : prev?.accentHex,
          progress: patch.progress !== undefined ? sanitizeProgress(patch.progress) : prev?.progress,
          spectrum: patch.spectrum !== undefined ? sanitizeSpectrum(patch.spectrum) : prev?.spectrum,
          updatedAt: Date.now(),
        },
      };
    }),

  clearSidebarWidget: (appId) =>
    set((state) => {
      const nextDismissed = { ...state.dismissedSidebarApps };
      if (appId) delete nextDismissed[appId];
      else if (state.sidebarWidget) delete nextDismissed[state.sidebarWidget.appId];
      if (!state.sidebarWidget) {
        return appId && state.dismissedSidebarApps[appId]
          ? { dismissedSidebarApps: nextDismissed }
          : state;
      }
      if (appId && state.sidebarWidget.appId !== appId) {
        return state.dismissedSidebarApps[appId]
          ? { dismissedSidebarApps: nextDismissed }
          : state;
      }
      return { sidebarWidget: null, dismissedSidebarApps: nextDismissed };
    }),

  dismissSidebarWidget: (appId) =>
    set((state) => {
      const nextSidebar = state.sidebarWidget?.appId === appId ? null : state.sidebarWidget;
      const stillHasIsland = state.island?.appId === appId;
      const nextKeepAlive = { ...state.keepAliveApps };
      if (!stillHasIsland) {
        delete nextKeepAlive[appId];
      }
      return {
        sidebarWidget: nextSidebar,
        keepAliveApps: nextKeepAlive,
        dismissedSidebarApps: { ...state.dismissedSidebarApps, [appId]: true },
      };
    }),

  setPipState: (pip) =>
    set({
      pip: pip ? { ...pip, updatedAt: Date.now() } : null,
    }),

  setKeepAlive: (appId, enabled, reason = 'audio') =>
    set((state) => {
      const exists = Boolean(state.keepAliveApps[appId]);
      if (enabled) {
        if (exists && state.keepAliveApps[appId].reason === reason) return state;
        const next = { ...state.keepAliveApps };
        const keys = Object.keys(next);
        if (!exists && keys.length >= MAX_KEEP_ALIVE_APPS) {
          if (reason === 'agent-tool' || reason === 'command') {
            // Host-initiated wake evicts the oldest keep-alive slot so AI tools are never starved.
            const oldestKey = keys.sort(
              (a, b) => (next[a]?.activatedAt ?? 0) - (next[b]?.activatedAt ?? 0),
            )[0];
            if (oldestKey) {
              delete next[oldestKey];
            }
          } else {
            return state;
          }
        }
        next[appId] = { appId, reason, activatedAt: Date.now() };
        return { keepAliveApps: next };
      }
      if (!exists) return state;
      const next = { ...state.keepAliveApps };
      delete next[appId];
      return { keepAliveApps: next };
    }),

  registerVisibleSurface: (appId) => {
    set((state) => ({
      visibleSurfaceCounts: {
        ...state.visibleSurfaceCounts,
        [appId]: (state.visibleSurfaceCounts[appId] ?? 0) + 1,
      },
    }));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      set((state) => {
        const nextCount = (state.visibleSurfaceCounts[appId] ?? 1) - 1;
        const next = { ...state.visibleSurfaceCounts };
        if (nextCount <= 0) delete next[appId];
        else next[appId] = nextCount;
        return { visibleSurfaceCounts: next };
      });
    };
  },

  enqueueCommand: (appId, event) =>
    set((state) => {
      const current = state.pendingCommands[appId] ?? [];
      const nextList = [...current, { ...event, issuedAt: Date.now() }].slice(-MAX_PENDING_COMMANDS_PER_APP);
      return {
        pendingCommands: {
          ...state.pendingCommands,
          [appId]: nextList,
        },
      };
    }),

  drainPendingCommands: (appId) => {
    const queued = get().pendingCommands[appId];
    if (!queued || queued.length === 0) return [];
    set((state) => {
      const next = { ...state.pendingCommands };
      delete next[appId];
      return { pendingCommands: next };
    });
    return queued;
  },

  clearAppSurfaces: (appId) =>
    set((state) => {
      const nextKeepAlive = { ...state.keepAliveApps };
      delete nextKeepAlive[appId];
      const nextPending = { ...state.pendingCommands };
      delete nextPending[appId];
      const nextDismissedIsland = { ...state.dismissedIslandApps };
      delete nextDismissedIsland[appId];
      const nextDismissedSidebar = { ...state.dismissedSidebarApps };
      delete nextDismissedSidebar[appId];
      return {
        island: state.island?.appId === appId ? null : state.island,
        sidebarWidget: state.sidebarWidget?.appId === appId ? null : state.sidebarWidget,
        pip: state.pip?.appId === appId ? null : state.pip,
        keepAliveApps: nextKeepAlive,
        dismissedIslandApps: nextDismissedIsland,
        dismissedSidebarApps: nextDismissedSidebar,
        pendingCommands: nextPending,
      };
    }),

  resetAll: () => {
    liveDispatchers.clear();
    set({
      island: null,
      sidebarWidget: null,
      pip: null,
      keepAliveApps: {},
      visibleSurfaceCounts: {},
      dismissedIslandApps: {},
      dismissedSidebarApps: {},
      pendingCommands: {},
    });
  },
}));

export function registerSparkSurfaceDispatcher(
  appId: string,
  dispatcher: SparkSurfaceDispatcher,
): () => void {
  let set = liveDispatchers.get(appId);
  if (!set) {
    set = new Set();
    liveDispatchers.set(appId, set);
  }
  set.add(dispatcher);

  // Drain any queued commands that arrived before this surface mounted.
  const queued = useSparkSurfaceStore.getState().drainPendingCommands(appId);
  for (const cmd of queued) {
    try {
      dispatcher({ action: cmd.action, payload: cmd.payload });
    } catch {
      // Ignore individual frame delivery failures.
    }
  }

  return () => {
    const current = liveDispatchers.get(appId);
    if (!current) return;
    current.delete(dispatcher);
    if (current.size === 0) {
      liveDispatchers.delete(appId);
    }
  };
}

export function hasLiveSparkSurfaceDispatcher(appId: string): boolean {
  const set = liveDispatchers.get(appId);
  return Boolean(set && set.size > 0);
}

export function deliverSparkSurfaceAction(
  appId: string,
  event: SparkSurfaceActionEvent,
): boolean {
  const set = liveDispatchers.get(appId);
  if (!set || set.size === 0) {
    useSparkSurfaceStore.getState().enqueueCommand(appId, event);
    return false;
  }
  for (const dispatcher of set) {
    try {
      dispatcher(event);
    } catch {
      // Continue notifying any other mounted surfaces for this Spark.
    }
  }
  return true;
}

export function supportsSparkSurface(
  declaredSurfaces: readonly SparkSurfaceKind[] | undefined,
  surface: SparkSurfaceKind,
): boolean {
  if (!declaredSurfaces || declaredSurfaces.length === 0) {
    return surface === 'stage' || surface === 'tile';
  }
  return declaredSurfaces.includes(surface);
}
