import { useCallback, type Ref, type RefObject } from 'react';

/** One host for both refs, including React 19 callback-ref cleanup. */
export function useJoinedRef<T>(local: RefObject<T | null>, forwarded?: Ref<T>) {
  return useCallback((node: T | null) => {
    local.current = node;
    const cleanup = typeof forwarded === 'function' ? forwarded(node) : undefined;
    if (forwarded && typeof forwarded !== 'function') forwarded.current = node;
    return () => {
      local.current = null;
      if (typeof cleanup === 'function') cleanup();
      else if (typeof forwarded === 'function') forwarded(null);
      else if (forwarded) forwarded.current = null;
    };
  }, [local, forwarded]);
}
