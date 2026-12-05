import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

export type SparkSortMode = 'recent' | 'name' | 'installed';
export type SparkViewMode = 'grid' | 'list';

interface SparkLibraryPrefsState {
  lastOpenedAtBySurface: Record<string, Record<string, number>>;
  sortBy: SparkSortMode;
  viewMode: SparkViewMode;
  recentCollapsed: boolean;
  recordOpened: (surfaceId: string, appId: string, timestamp?: number) => void;
  setSortBy: (sortBy: SparkSortMode) => void;
  setViewMode: (viewMode: SparkViewMode) => void;
  setRecentCollapsed: (collapsed: boolean) => void;
}

const EMPTY_OPENED: Record<string, number> = {};

function normalizeOpenedMap(value: unknown): Record<string, Record<string, number>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, Record<string, number>> = {};
  for (const [surfaceId, entries] of Object.entries(value)) {
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const cleaned: Record<string, number> = {};
    for (const [appId, ts] of Object.entries(entries)) {
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        cleaned[appId] = ts;
      }
    }
    result[surfaceId] = cleaned;
  }
  return result;
}

export const useSparkLibraryPrefsStore = create<SparkLibraryPrefsState>()(persist(
  (set) => ({
    lastOpenedAtBySurface: {},
    sortBy: 'recent',
    viewMode: 'grid',
    recentCollapsed: false,
    recordOpened: (surfaceId, appId, timestamp = Date.now()) => set((state) => {
      if (!appId.trim()) return state;
      const current = state.lastOpenedAtBySurface[surfaceId] ?? EMPTY_OPENED;
      return {
        lastOpenedAtBySurface: {
          ...state.lastOpenedAtBySurface,
          [surfaceId]: { ...current, [appId]: timestamp },
        },
      };
    }),
    setSortBy: (sortBy) => set({ sortBy }),
    setViewMode: (viewMode) => set({ viewMode }),
    setRecentCollapsed: (recentCollapsed) => set({ recentCollapsed }),
  }),
  {
    name: 'openbitfun-spark-library-prefs',
    storage: createJSONStorage(() => localStorage),
    partialize: (state) => ({
      lastOpenedAtBySurface: state.lastOpenedAtBySurface,
      sortBy: state.sortBy,
      viewMode: state.viewMode,
      recentCollapsed: state.recentCollapsed,
    }),
    merge: (persisted, current) => {
      const raw = persisted as Partial<SparkLibraryPrefsState> | null;
      return {
        ...current,
        lastOpenedAtBySurface: normalizeOpenedMap(raw?.lastOpenedAtBySurface),
        sortBy: raw?.sortBy === 'name' || raw?.sortBy === 'installed' || raw?.sortBy === 'recent'
          ? raw.sortBy
          : current.sortBy,
        viewMode: raw?.viewMode === 'list' || raw?.viewMode === 'grid'
          ? raw.viewMode
          : current.viewMode,
        recentCollapsed: typeof raw?.recentCollapsed === 'boolean'
          ? raw.recentCollapsed
          : current.recentCollapsed,
      };
    },
  },
));
