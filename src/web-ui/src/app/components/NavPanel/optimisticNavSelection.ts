import { useSyncExternalStore } from 'react';

export interface OptimisticNavSelection {
  workspaceId: string | null;
  sessionId: string | null;
  token: number;
}

const OPTIMISTIC_FALLBACK_TIMEOUT_MS = 2200;

let currentToken = 0;
let state: OptimisticNavSelection = {
  workspaceId: null,
  sessionId: null,
  token: 0,
};
let clearTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function scheduleAutoClear(token: number): void {
  if (clearTimer !== null) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  clearTimer = setTimeout(() => {
    clearTimer = null;
    if (state.token === token) {
      state = { workspaceId: null, sessionId: null, token: state.token };
      notify();
    }
  }, OPTIMISTIC_FALLBACK_TIMEOUT_MS);
}

/**
 * Mark a workspace (e.g. an assistant row) as optimistically selected on click
 * so the sidebar highlights on the first frame instead of waiting for host IPC.
 */
export function beginOptimisticWorkspaceSelection(workspaceId: string): number {
  const token = ++currentToken;
  state = {
    workspaceId,
    sessionId: null,
    token,
  };
  scheduleAutoClear(token);
  notify();
  return token;
}

/**
 * Mark a session row (and optionally its owning workspace) as optimistically
 * selected on pointerdown/click so active feedback lands immediately.
 */
export function beginOptimisticSessionSelection(
  sessionId: string,
  workspaceId?: string | null,
): number {
  const token = ++currentToken;
  state = {
    workspaceId: workspaceId ?? state.workspaceId,
    sessionId,
    token,
  };
  scheduleAutoClear(token);
  notify();
  return token;
}

/**
 * Clear optimistic selection once the owning navigation request settles,
 * without wiping a newer user click that superseded it.
 */
export function clearOptimisticNavSelection(token?: number): void {
  if (token !== undefined && state.token !== token) {
    return;
  }
  if (state.workspaceId === null && state.sessionId === null) {
    return;
  }
  if (clearTimer !== null) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  state = { workspaceId: null, sessionId: null, token: state.token };
  notify();
}

export function getOptimisticNavSelectionSnapshot(): OptimisticNavSelection {
  return state;
}

export function subscribeOptimisticNavSelection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useOptimisticNavSelection(): OptimisticNavSelection {
  return useSyncExternalStore(
    subscribeOptimisticNavSelection,
    getOptimisticNavSelectionSnapshot,
    getOptimisticNavSelectionSnapshot,
  );
}
