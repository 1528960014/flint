import type { Session } from '@/flow_chat/types/flow-chat';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useActiveSession } from '@/flow_chat/store/modernFlowChatStore';
import {
  sessionWorktreeLocator,
  WorktreeSwitcherStore,
  type WorktreeSnapshot,
} from './worktreeSwitcherStore';

const LOADING_SNAPSHOT: WorktreeSnapshot = { phase: 'loading' };

/**
 * Binds the switcher to the active chat session's project. A session without a
 * project path (rare shell states) keeps the switcher inert instead of aiming
 * it at the wrong repository.
 */
export function useWorktreeSwitcherSession(): {
  session: Session | null;
  store: WorktreeSwitcherStore | null;
} {
  const session = useActiveSession();

  const locator = useMemo(() => sessionWorktreeLocator(session), [session]);
  const locatorKey = locator
    ? `${locator.projectWorkspaceId ?? ''}|${locator.projectWorkspacePath}`
    : '';

  // One store per locator identity, created synchronously so consumers never
  // render without it. The effect disposes the previous store only when the
  // locator actually changes.
  const store = useMemo(() => (locator ? new WorktreeSwitcherStore(locator) : null), [locatorKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!store) {
      return;
    }
    void store.refresh();
    return () => {
      store.dispose();
    };
  }, [store]);

  return { session, store };
}

/** Re-renders on every store notification and exposes the current snapshot. */
export function useWorktreeSwitcherSnapshot(
  store: WorktreeSwitcherStore | null,
): WorktreeSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? (() => {}),
    [store],
  );
  const getSnapshot = useCallback(
    () => store?.getSnapshot() ?? LOADING_SNAPSHOT,
    [store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
