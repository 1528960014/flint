import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';
import type {
  ContentRef,
  LayoutNode,
  PaneId,
  PaneMode,
  PaneSlot,
  ResourceId,
  WorkbenchLayoutActions,
  WorkbenchLayoutSnapshot,
} from '@/domains/contracts/layout';
import { domainEventBus } from '@/domains/events/domainEventBus';

export const MIN_SECONDARY_WIDTH = 280;
export const MAX_SECONDARY_WIDTH = 760;
export const DEFAULT_SECONDARY_WIDTH = 440;

const SECONDARY_WIDTH_STORAGE_KEY = 'flint.ui-next.secondaryWidth';

function clampSecondaryWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SECONDARY_WIDTH;
  return Math.min(MAX_SECONDARY_WIDTH, Math.max(MIN_SECONDARY_WIDTH, Math.round(width)));
}

function readStoredSecondaryWidth(): number {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return DEFAULT_SECONDARY_WIDTH;
    const raw = window.localStorage.getItem(SECONDARY_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SECONDARY_WIDTH;
    return clampSecondaryWidth(Number(raw));
  } catch {
    return DEFAULT_SECONDARY_WIDTH;
  }
}

function writeStoredSecondaryWidth(width: number): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SECONDARY_WIDTH_STORAGE_KEY, String(width));
    }
  } catch {
    // Ignore storage errors.
  }
}

/**
 * Derives the canonical L4 ResourceId from a logical ContentRef.
 * Notice that `file` and `file-preview` share the same ResourceId (`file:<workspace>:<path>`)
 * so multiple panes (or Wave 2 Easel cards) never split the underlying L4 entity.
 */
export function deriveResourceId(contentRef: ContentRef | null): ResourceId | null {
  if (!contentRef) return null;
  switch (contentRef.kind) {
    case 'session':
      return `session:${contentRef.sessionId}`;
    case 'file':
    case 'file-preview':
      return `file:${contentRef.workspaceId}:${contentRef.path}`;
    case 'diff':
    case 'diff-preview':
      return `diff:${contentRef.workspaceId}:${contentRef.path}:${contentRef.staged ? 'staged' : 'unstaged'}`;
    case 'visual': return JSON.stringify(['visual',contentRef.ownerId,contentRef.workspaceId,contentRef.sessionId,contentRef.turnId,contentRef.itemId,contentRef.uri,contentRef.receiptId]);
    case 'terminal':
      return `terminal:${contentRef.terminalId}`;
    case 'git':
      return `git:${contentRef.workspaceId}`;
    case 'super-agent':
      return 'super-agent:overview';
    case 'spark':
      return `spark:${contentRef.sparkId}`;
  }
}

export function buildSessionLayoutKey(sessionId: string, workspaceId?: string | null): string {
  return workspaceId ? `${workspaceId}::${sessionId}` : sessionId;
}

function computeSplitRatio(secondaryWidth: number): number {
  const normalized = 1 - secondaryWidth / 1280;
  return Math.min(0.78, Math.max(0.35, Number(normalized.toFixed(3))));
}

export interface WorkbenchLayoutStoreState
  extends WorkbenchLayoutSnapshot,
    WorkbenchLayoutActions {
  activeSessionKey: string | null;
  secondaryOwnerKey: string | null;
  /**
   * "Click != Spread" (点开 ≠ 摊开): binds the primary slot to a session without
   * implicitly spawning tabs or popping open the secondary preview slot.
   */
  focusSessionInPrimary: (sessionId: string, workspaceId?: string | null) => void;
  /**
   * Opens or replaces the right read-only preview slot; if the exact same
   * preview content is already visible, toggles it closed.
   */
  toggleSecondaryPreview: (contentRef: ContentRef, resourceId?: ResourceId | null) => void;
  /** Reserved Wave 2 Arc Easel slot registration without breaking Wave 1 panes. */
  registerEaselPane: (
    paneId: PaneId,
    contentRef: ContentRef | null,
    resourceId?: ResourceId | null,
  ) => void;
  /** Reserved Wave 2 Arc Easel grid mode switcher. */
  setEaselGrid: (paneIds: PaneId[], columns?: number) => void;
  reset: () => void;
}

function createInitialLayoutState(): WorkbenchLayoutSnapshot & { activeSessionKey: string | null; secondaryOwnerKey: string | null } {
  return {
    panesById: {
      primary: {
        paneId: 'primary',
        contentRef: null,
        resourceId: null,
      },
      secondary: {
        paneId: 'secondary',
        contentRef: null,
        resourceId: null,
      },
    },
    activePaneId: 'primary',
    layoutTree: { type: 'single', paneId: 'primary' },
    secondaryVisible: false,
    secondaryWidth: readStoredSecondaryWidth(),
    paneModeBySession: {},
    activeSessionKey: null,
    secondaryOwnerKey: null,
  };
}

export const useWorkbenchLayoutStore = create<WorkbenchLayoutStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...createInitialLayoutState(),

    bindPane(paneId: PaneId, contentRef: ContentRef | null, resourceId?: ResourceId | null) {
      const resolvedResourceId =
        resourceId !== undefined ? resourceId : deriveResourceId(contentRef);

      set(state => {
        const existing = state.panesById[paneId];
        const nextSlot: PaneSlot = {
          paneId,
          contentRef,
          resourceId: resolvedResourceId,
          pinned: existing?.pinned,
        };
        return {
          panesById: {
            ...state.panesById,
            [paneId]: nextSlot,
          },
        };
      });
    },

    setActivePane(paneId: PaneId) {
      if (!get().panesById[paneId]) return;
      set({ activePaneId: paneId });
    },

    focusSessionInPrimary(sessionId: string, workspaceId: string | null = null) {
      const sessionKey = buildSessionLayoutKey(sessionId, workspaceId);
      const contentRef: ContentRef = { kind: 'session', sessionId };
      const resourceId = deriveResourceId(contentRef);

      set(state => {
        const rememberedMode: PaneMode = state.paneModeBySession[sessionKey] ?? 'chat-only';
        const hasSecondaryContent = state.secondaryOwnerKey === sessionKey && Boolean(state.panesById.secondary?.contentRef);
        const shouldShowSecondary = rememberedMode !== 'chat-only' && hasSecondaryContent;
        const nextLayoutTree: LayoutNode = shouldShowSecondary
          ? {
              type: 'split-2',
              direction: 'horizontal',
              ratio: computeSplitRatio(state.secondaryWidth),
              first: 'primary',
              second: 'secondary',
            }
          : { type: 'single', paneId: 'primary' };

        return {
          activeSessionKey: sessionKey,
          activePaneId: 'primary',
          secondaryVisible: shouldShowSecondary,
          layoutTree: nextLayoutTree,
          panesById: {
            ...state.panesById,
            primary: {
              ...state.panesById.primary,
              paneId: 'primary',
              contentRef,
              resourceId,
            },
          },
        };
      });
    },

    openInSecondaryPane(contentRef: ContentRef, resourceId?: ResourceId | null) {
      const resolvedResourceId =
        resourceId !== undefined ? resourceId : deriveResourceId(contentRef);

      set(state => {
        const nextModeBySession = state.activeSessionKey
          ? { ...state.paneModeBySession, [state.activeSessionKey]: 'split' as const }
          : state.paneModeBySession;

        return {
          panesById: {
            ...state.panesById,
            secondary: {
              ...state.panesById.secondary,
              paneId: 'secondary',
              contentRef,
              resourceId: resolvedResourceId,
            },
          },
          secondaryVisible: true,
          secondaryOwnerKey: state.activeSessionKey,
          activePaneId: 'secondary',
          layoutTree: {
            type: 'split-2',
            direction: 'horizontal',
            ratio: computeSplitRatio(state.secondaryWidth),
            first: 'primary',
            second: 'secondary',
          },
          paneModeBySession: nextModeBySession,
        };
      });
    },

    toggleSecondaryPreview(contentRef: ContentRef, resourceId?: ResourceId | null) {
      const state = get();
      const targetResourceId =
        resourceId !== undefined ? resourceId : deriveResourceId(contentRef);
      const currentSecondary = state.panesById.secondary;
      const isSamePreview =
        state.secondaryVisible &&
        currentSecondary?.contentRef?.kind === contentRef.kind &&
        currentSecondary.resourceId === targetResourceId;

      if (isSamePreview) {
        state.closeSecondaryPane();
      } else {
        state.openInSecondaryPane(contentRef, targetResourceId);
      }
    },

    closeSecondaryPane() {
      set(state => {
        const nextModeBySession = state.activeSessionKey
          ? { ...state.paneModeBySession, [state.activeSessionKey]: 'chat-only' as const }
          : state.paneModeBySession;

        return {
          panesById: {
            ...state.panesById,
            secondary: {
              ...state.panesById.secondary,
              paneId: 'secondary',
              contentRef: null,
              resourceId: null,
            },
          },
          secondaryVisible: false,
          secondaryOwnerKey: null,
          activePaneId: 'primary',
          layoutTree: { type: 'single', paneId: 'primary' },
          paneModeBySession: nextModeBySession,
        };
      });
    },

    setSecondaryWidth(width: number) {
      const clamped = clampSecondaryWidth(width);
      writeStoredSecondaryWidth(clamped);
      set(state => ({
        secondaryWidth: clamped,
        layoutTree:
          state.layoutTree.type === 'split-2'
            ? { ...state.layoutTree, ratio: computeSplitRatio(clamped) }
            : state.layoutTree,
      }));
    },

    setSessionPaneMode(sessionKey: string, mode: PaneMode) {
      set(state => {
        const nextMap = { ...state.paneModeBySession, [sessionKey]: mode };
        const isCurrent = state.activeSessionKey === sessionKey;
        if (!isCurrent) {
          return { paneModeBySession: nextMap };
        }
        const shouldShowSecondary = mode !== 'chat-only' && state.secondaryOwnerKey === sessionKey && Boolean(state.panesById.secondary?.contentRef);
        return {
          paneModeBySession: nextMap,
          secondaryVisible: shouldShowSecondary,
          layoutTree: shouldShowSecondary
            ? {
                type: 'split-2',
                direction: 'horizontal',
                ratio: computeSplitRatio(state.secondaryWidth),
                first: 'primary',
                second: 'secondary',
              }
            : { type: 'single', paneId: 'primary' },
        };
      });
    },

    registerEaselPane(paneId: PaneId, contentRef: ContentRef | null, resourceId?: ResourceId | null) {
      get().bindPane(paneId, contentRef, resourceId);
    },

    setEaselGrid(paneIds: PaneId[], columns = 2) {
      const safeColumns = Math.max(1, Math.min(4, Math.round(columns)));
      set(state => {
        const nextPanes = { ...state.panesById };
        for (const paneId of paneIds) {
          if (!nextPanes[paneId]) {
            nextPanes[paneId] = { paneId, contentRef: null, resourceId: null };
          }
        }
        return {
          panesById: nextPanes,
          layoutTree: {
            type: 'easel-grid',
            columns: safeColumns,
            paneIds: [...paneIds],
          },
        };
      });
    },

    reset() {
      set({
        panesById: {
          primary: { paneId: 'primary', contentRef: null, resourceId: null },
          secondary: { paneId: 'secondary', contentRef: null, resourceId: null },
        },
        activePaneId: 'primary',
        layoutTree: { type: 'single', paneId: 'primary' },
        secondaryVisible: false,
        secondaryWidth: DEFAULT_SECONDARY_WIDTH,
        paneModeBySession: {},
        activeSessionKey: null,
        secondaryOwnerKey: null,
      });
    },
  })),
);

export function attachWorkbenchLayoutEventBridge(): () => void {
  const unsubSelect = domainEventBus.on('session:selected', payload => {
    useWorkbenchLayoutStore
      .getState()
      .focusSessionInPrimary(payload.sessionId, payload.workspaceId ?? null);
  });

  const unsubOpen = domainEventBus.on('workbench:openContent', payload => {
    const store = useWorkbenchLayoutStore.getState();
    if (!payload.paneId || payload.paneId === 'secondary') {
      store.openInSecondaryPane(payload.contentRef, payload.resourceId);
      return;
    }
    store.bindPane(payload.paneId, payload.contentRef, payload.resourceId);
    store.setActivePane(payload.paneId);
  });

  return () => {
    unsubSelect();
    unsubOpen();
  };
}
