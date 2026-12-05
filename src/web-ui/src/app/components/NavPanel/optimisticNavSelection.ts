import { useSyncExternalStore } from 'react';

export interface OptimisticNavSelection {
  workspaceId: string | null;
  sessionId: string | null;
  topActionId: string | null;
  token: number;
}

const OPTIMISTIC_FALLBACK_TIMEOUT_MS = 2200;

let currentToken = 0;
let state: OptimisticNavSelection = {
  workspaceId: null,
  sessionId: null,
  topActionId: null,
  token: 0,
};
let clearTimer: ReturnType<typeof setTimeout> | null = null;
let pendingTopActionFrame: number | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function cancelPendingTopActionFrame(): void {
  if (pendingTopActionFrame !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(pendingTopActionFrame);
  }
  pendingTopActionFrame = null;
}

function scheduleAutoClear(token: number): void {
  if (clearTimer !== null) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  clearTimer = setTimeout(() => {
    clearTimer = null;
    if (state.token === token) {
      state = { workspaceId: null, sessionId: null, topActionId: null, token: state.token };
      notify();
    }
  }, OPTIMISTIC_FALLBACK_TIMEOUT_MS);
}

/**
 * Mark a workspace (e.g. an assistant row) as optimistically selected on click
 * so the sidebar highlights on the first frame instead of waiting for host IPC.
 */
export function beginOptimisticWorkspaceSelection(workspaceId: string): number {
  cancelPendingTopActionFrame();
  const token = ++currentToken;
  state = {
    workspaceId,
    sessionId: null,
    topActionId: null,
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
  cancelPendingTopActionFrame();
  const token = ++currentToken;
  state = {
    workspaceId: workspaceId ?? state.workspaceId,
    sessionId,
    topActionId: null,
    token,
  };
  scheduleAutoClear(token);
  notify();
  return token;
}

/**
 * Mark a top navigation item (Home, Super Agent, Assistants, Agents, Spark, Skills)
 * as optimistically selected on click so the sidebar highlights on frame 0 while
 * letting the browser paint the press-release animation before mounting heavy scenes.
 */
export function beginOptimisticTopActionSelection(topActionId: string): number {
  cancelPendingTopActionFrame();
  const token = ++currentToken;
  state = {
    workspaceId: null,
    sessionId: null,
    topActionId,
    token,
  };
  scheduleAutoClear(token);
  notify();
  return token;
}

/**
 * Yield one paint frame before committing a top-level scene switch so the
 * pointer-up spring-back animation is not starved by synchronous scene mount work.
 */
export function scheduleOptimisticTopAction(
  token: number,
  run: () => void | Promise<unknown>,
  onError?: (error: unknown) => void,
): void {
  cancelPendingTopActionFrame();
  const execute = () => {
    pendingTopActionFrame = null;
    if (state.token !== token) {
      return;
    }
    void Promise.resolve()
      .then(() => run())
      .catch((error) => {
        onError?.(error);
      })
      .finally(() => {
        clearOptimisticNavSelection(token);
      });
  };

  if (import.meta.env.MODE === 'test' || typeof requestAnimationFrame !== 'function') {
    execute();
    return;
  }

  pendingTopActionFrame = requestAnimationFrame(execute);
}

/**
 * Clear optimistic selection once the owning navigation request settles,
 * without wiping a newer user click that superseded it.
 */
export function clearOptimisticNavSelection(token?: number): void {
  if (token !== undefined && state.token !== token) {
    return;
  }
  cancelPendingTopActionFrame();
  if (state.workspaceId === null && state.sessionId === null && state.topActionId === null) {
    return;
  }
  if (clearTimer !== null) {
    clearTimeout(clearTimer);
    clearTimer = null;
  }
  state = { workspaceId: null, sessionId: null, topActionId: null, token: state.token };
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
