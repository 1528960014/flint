/**
 * Per-instance CommandBar / ChatInput domain store (Arc Round 6 pattern).
 *
 * Mirrors Arc's `CommandBar/` 4-domain separation:
 * - Store: draft text, focus, submit/queue flags
 * - Suggestions: decoupled `SuggestionViewState` + explicit dismiss reasons
 * - Instance: keyed by `instanceId` (session/pane scoped, never a global singleton)
 * - Privacy: independent suggestion/history privacy flags
 *
 * Also records interaction latency histograms via `diagnostics`.
 */

import { create } from 'zustand';
import {
  recordDiagnosticAction,
  recordHistogramSample,
  recordStoreWrite,
} from '@/infrastructure/diagnostics';

export type CommandBarDismissReason =
  | 'item-selected'
  | 'escape'
  | 'session-switch'
  | 'blur'
  | 'submit'
  | 'programmatic';

export type SuggestionPopupKind = 'none' | 'slash' | 'mention' | 'skill';

export interface SuggestionViewState {
  popupKind: SuggestionPopupKind;
  query: string;
  highlightedIndex: number;
  highlightedItemId: string | null;
  lastDismissReason: CommandBarDismissReason | null;
  openedAtMs: number | null;
}

export interface CommandBarPrivacyState {
  allowPromptSuggestions: boolean;
  allowInputHistoryRecall: boolean;
  allowExternalCommandLookup: boolean;
}

export interface CommandBarInstanceState {
  instanceId: string;
  draftText: string;
  isFocused: boolean;
  isSubmitting: boolean;
  suggestions: SuggestionViewState;
  privacy: CommandBarPrivacyState;
  lastUpdatedAt: number;
}

export interface CommandBarRegistryStore {
  instances: Record<string, CommandBarInstanceState>;
  ensureInstance: (instanceId: string) => CommandBarInstanceState;
  disposeInstance: (instanceId: string) => void;
  setDraftText: (instanceId: string, text: string) => void;
  setFocused: (instanceId: string, focused: boolean) => void;
  setSubmitting: (instanceId: string, submitting: boolean) => void;
  openSuggestions: (instanceId: string, popupKind: Exclude<SuggestionPopupKind, 'none'>, query: string) => void;
  highlightSuggestion: (instanceId: string, index: number, itemId: string | null) => void;
  dismissSuggestions: (instanceId: string, reason: CommandBarDismissReason) => void;
  updatePrivacy: (instanceId: string, patch: Partial<CommandBarPrivacyState>) => void;
  resetForTests: () => void;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function createDefaultCommandBarInstance(instanceId: string): CommandBarInstanceState {
  return {
    instanceId,
    draftText: '',
    isFocused: false,
    isSubmitting: false,
    suggestions: {
      popupKind: 'none',
      query: '',
      highlightedIndex: 0,
      highlightedItemId: null,
      lastDismissReason: null,
      openedAtMs: null,
    },
    privacy: {
      allowPromptSuggestions: true,
      allowInputHistoryRecall: true,
      allowExternalCommandLookup: true,
    },
    lastUpdatedAt: Date.now(),
  };
}

function getOrCreate(
  instances: Record<string, CommandBarInstanceState>,
  instanceId: string,
): CommandBarInstanceState {
  return instances[instanceId] ?? createDefaultCommandBarInstance(instanceId);
}

export const useCommandBarInstanceStore = create<CommandBarRegistryStore>((set, get) => ({
  instances: {},

  ensureInstance(instanceId) {
    const existing = get().instances[instanceId];
    if (existing) return existing;
    const created = createDefaultCommandBarInstance(instanceId);
    set((state) => ({
      instances: { ...state.instances, [instanceId]: created },
    }));
    return created;
  },

  disposeInstance(instanceId) {
    if (!get().instances[instanceId]) return;
    set((state) => {
      const next = { ...state.instances };
      delete next[instanceId];
      return { instances: next };
    });
  },

  setDraftText(instanceId, text) {
    const current = getOrCreate(get().instances, instanceId);
    if (current.draftText === text) return;
    recordStoreWrite('CommandBarInstanceStore', 'draft');
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          draftText: text,
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  setFocused(instanceId, focused) {
    const current = getOrCreate(get().instances, instanceId);
    if (current.isFocused === focused) return;
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          isFocused: focused,
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  setSubmitting(instanceId, submitting) {
    const current = getOrCreate(get().instances, instanceId);
    if (current.isSubmitting === submitting) return;
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          isSubmitting: submitting,
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  openSuggestions(instanceId, popupKind, query) {
    const current = getOrCreate(get().instances, instanceId);
    const wasClosed = current.suggestions.popupKind === 'none';
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          suggestions: {
            ...current.suggestions,
            popupKind,
            query,
            highlightedIndex: 0,
            highlightedItemId: null,
            openedAtMs: wasClosed ? nowMs() : current.suggestions.openedAtMs,
          },
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  highlightSuggestion(instanceId, index, itemId) {
    const current = getOrCreate(get().instances, instanceId);
    if (
      current.suggestions.highlightedIndex === index &&
      current.suggestions.highlightedItemId === itemId
    ) {
      return;
    }
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          suggestions: {
            ...current.suggestions,
            highlightedIndex: Math.max(0, index),
            highlightedItemId: itemId,
          },
        },
      },
    }));
  },

  dismissSuggestions(instanceId, reason) {
    const current = getOrCreate(get().instances, instanceId);
    if (current.suggestions.popupKind === 'none') return;

    if (current.suggestions.openedAtMs !== null) {
      recordHistogramSample(
        `input.commandBar.sessionMs.${reason}`,
        Math.max(0, nowMs() - current.suggestions.openedAtMs),
      );
    }
    recordDiagnosticAction('input', 'commandbar_dismissed', `${instanceId}:${reason}`);

    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          suggestions: {
            popupKind: 'none',
            query: '',
            highlightedIndex: 0,
            highlightedItemId: null,
            lastDismissReason: reason,
            openedAtMs: null,
          },
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  updatePrivacy(instanceId, patch) {
    const current = getOrCreate(get().instances, instanceId);
    set((state) => ({
      instances: {
        ...state.instances,
        [instanceId]: {
          ...current,
          privacy: { ...current.privacy, ...patch },
          lastUpdatedAt: Date.now(),
        },
      },
    }));
  },

  resetForTests() {
    set({ instances: {} });
  },
}));
