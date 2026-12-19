/**
 * sparkPortalStore — 单实例常驻 Spark 的可见槽位注册表。
 * 声明 `background_audio: true` 的 Spark 由 SparkKeepAliveHost 持有唯一活体 iframe，
 * 各个可见表面（stage / tile）仅注册锚点容器与激活态，切换场景或分屏时不销毁音频实例。
 */
import type React from 'react';
import { create } from 'zustand';
import type { Spark, SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';

export interface SparkPortalSlotEntry {
  slotId: string;
  appId: string;
  surface: Extract<SparkSurfaceKind, 'stage' | 'tile'>;
  app: Spark;
  isActive: boolean;
  strictRuntime: boolean;
  workspacePath: string | null;
  activatedAt: number;
}

const slotElements = new Map<string, HTMLElement>();
const slotCallbacks = new Map<
  string,
  {
    onReady?: () => void;
    chromeActionRef?: React.MutableRefObject<((actionId: string) => void) | null>;
  }
>();
const frameSurfaceNotifiers = new Map<string, (surface: SparkSurfaceKind | 'background') => void>();

export interface SparkPortalState {
  slotsByApp: Record<string, SparkPortalSlotEntry[]>;
  activeSlotByApp: Record<string, string>;
  reloadEpochByApp: Record<string, number>;
  readyByApp: Record<string, boolean>;
  elementRev: number;
  registerSlot: (
    entry: Omit<SparkPortalSlotEntry, 'activatedAt'>,
    element: HTMLElement | null,
    callbacks?: {
      onReady?: () => void;
      chromeActionRef?: React.MutableRefObject<((actionId: string) => void) | null>;
    },
  ) => void;
  updateSlotElement: (slotId: string, element: HTMLElement | null) => void;
  focusSlot: (appId: string, slotId: string) => void;
  bumpReloadEpoch: (appId: string) => void;
  markPortalReady: (appId: string, ready: boolean) => void;
  unregisterSlot: (appId: string, slotId: string) => void;
  clearAppSlots: (appId: string) => void;
  resetAll: () => void;
}

function pickActiveSlotId(list: SparkPortalSlotEntry[], preferredId?: string): string | undefined {
  const activeOnly = list.filter((item) => item.isActive);
  if (activeOnly.length === 0) return undefined;
  if (preferredId && activeOnly.some((item) => item.slotId === preferredId)) {
    return preferredId;
  }
  return [...activeOnly].sort((a, b) => b.activatedAt - a.activatedAt)[0]?.slotId;
}

export const useSparkPortalStore = create<SparkPortalState>((set) => ({
  slotsByApp: {},
  activeSlotByApp: {},
  reloadEpochByApp: {},
  readyByApp: {},
  elementRev: 0,

  registerSlot: (entry, element, callbacks) => {
    const prevEl = slotElements.get(entry.slotId) ?? null;
    if (element) slotElements.set(entry.slotId, element);
    else slotElements.delete(entry.slotId);
    if (callbacks) slotCallbacks.set(entry.slotId, callbacks);

    const now = Date.now();
    set((state) => {
      const existing = state.slotsByApp[entry.appId] ?? [];
      const prevIdx = existing.findIndex((item) => item.slotId === entry.slotId);
      const prevEntry = prevIdx >= 0 ? existing[prevIdx] : null;
      const justActivated = entry.isActive && (!prevEntry || !prevEntry.isActive);
      const nextEntry: SparkPortalSlotEntry = {
        ...entry,
        activatedAt: justActivated || !prevEntry ? now : prevEntry.activatedAt,
      };
      const nextList =
        prevIdx >= 0
          ? existing.map((item, idx) => (idx === prevIdx ? nextEntry : item))
          : [...existing, nextEntry];

      const preferred = justActivated ? entry.slotId : state.activeSlotByApp[entry.appId];
      const nextActiveId = pickActiveSlotId(nextList, preferred);
      const nextActiveMap = { ...state.activeSlotByApp };
      if (nextActiveId) nextActiveMap[entry.appId] = nextActiveId;
      else delete nextActiveMap[entry.appId];

      return {
        slotsByApp: { ...state.slotsByApp, [entry.appId]: nextList },
        activeSlotByApp: nextActiveMap,
        elementRev: prevEl !== element ? state.elementRev + 1 : state.elementRev,
      };
    });
  },

  updateSlotElement: (slotId, element) => {
    const prevEl = slotElements.get(slotId) ?? null;
    if (prevEl === element) return;
    if (element) slotElements.set(slotId, element);
    else slotElements.delete(slotId);
    set((state) => ({ elementRev: state.elementRev + 1 }));
  },

  focusSlot: (appId, slotId) =>
    set((state) => {
      const list = state.slotsByApp[appId];
      if (!list || !list.some((item) => item.slotId === slotId && item.isActive)) return state;
      const now = Date.now();
      return {
        slotsByApp: {
          ...state.slotsByApp,
          [appId]: list.map((item) =>
            item.slotId === slotId ? { ...item, activatedAt: now } : item,
          ),
        },
        activeSlotByApp: { ...state.activeSlotByApp, [appId]: slotId },
      };
    }),

  bumpReloadEpoch: (appId) =>
    set((state) => ({
      reloadEpochByApp: {
        ...state.reloadEpochByApp,
        [appId]: (state.reloadEpochByApp[appId] ?? 0) + 1,
      },
      readyByApp: { ...state.readyByApp, [appId]: false },
    })),

  markPortalReady: (appId, ready) =>
    set((state) => {
      if (Boolean(state.readyByApp[appId]) === ready) return state;
      return { readyByApp: { ...state.readyByApp, [appId]: ready } };
    }),

  unregisterSlot: (appId, slotId) => {
    slotElements.delete(slotId);
    slotCallbacks.delete(slotId);
    set((state) => {
      const list = state.slotsByApp[appId];
      if (!list) return state;
      const nextList = list.filter((item) => item.slotId !== slotId);
      const nextSlots = { ...state.slotsByApp };
      const nextActive = { ...state.activeSlotByApp };
      if (nextList.length === 0) {
        delete nextSlots[appId];
        delete nextActive[appId];
      } else {
        nextSlots[appId] = nextList;
        const picked = pickActiveSlotId(nextList, nextActive[appId] === slotId ? undefined : nextActive[appId]);
        if (picked) nextActive[appId] = picked;
        else delete nextActive[appId];
      }
      return { slotsByApp: nextSlots, activeSlotByApp: nextActive, elementRev: state.elementRev + 1 };
    });
  },

  clearAppSlots: (appId) => {
    const existing = useSparkPortalStore.getState().slotsByApp[appId] ?? [];
    for (const item of existing) {
      slotElements.delete(item.slotId);
      slotCallbacks.delete(item.slotId);
    }
    set((state) => {
      const nextSlots = { ...state.slotsByApp };
      const nextActive = { ...state.activeSlotByApp };
      const nextReady = { ...state.readyByApp };
      delete nextSlots[appId];
      delete nextActive[appId];
      delete nextReady[appId];
      return {
        slotsByApp: nextSlots,
        activeSlotByApp: nextActive,
        readyByApp: nextReady,
        elementRev: state.elementRev + 1,
      };
    });
  },

  resetAll: () => {
    slotElements.clear();
    slotCallbacks.clear();
    frameSurfaceNotifiers.clear();
    set({
      slotsByApp: {},
      activeSlotByApp: {},
      reloadEpochByApp: {},
      readyByApp: {},
      elementRev: 0,
    });
  },
}));

export function getSparkPortalSlotElement(slotId: string): HTMLElement | null {
  return slotElements.get(slotId) ?? null;
}

export function getSparkPortalSlotCallbacks(slotId: string) {
  return slotCallbacks.get(slotId);
}

export function registerSparkPortalSurfaceNotifier(
  appId: string,
  notifier: (surface: SparkSurfaceKind | 'background') => void,
): () => void {
  frameSurfaceNotifiers.set(appId, notifier);
  return () => {
    if (frameSurfaceNotifiers.get(appId) === notifier) {
      frameSurfaceNotifiers.delete(appId);
    }
  };
}

export function notifySparkPortalSurface(
  appId: string,
  surface: SparkSurfaceKind | 'background',
): void {
  frameSurfaceNotifiers.get(appId)?.(surface);
}
