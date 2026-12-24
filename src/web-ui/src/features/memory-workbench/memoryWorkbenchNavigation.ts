import { create } from 'zustand';
import type { MemoryScopeId, MemoryTargetContext } from './types';

interface MemoryWorkbenchNavigationState {
  pendingScope: MemoryScopeId | null;
  pendingTarget: MemoryTargetContext | null;
  requestScope: (scope: MemoryScopeId, target?: MemoryTargetContext | null) => void;
  consumeScope: () => MemoryScopeId | null;
  consumeTarget: () => MemoryTargetContext | null;
}

export const useMemoryWorkbenchNavigationStore = create<MemoryWorkbenchNavigationState>((set, get) => ({
  pendingScope: null,
  pendingTarget: null,
  requestScope: (scope, target = null) => set({ pendingScope: scope, pendingTarget: target }),
  consumeScope: () => {
    const scope = get().pendingScope;
    if (scope !== null) {
      set({ pendingScope: null });
    }
    return scope;
  },
  consumeTarget: () => {
    const target = get().pendingTarget;
    if (target !== null) {
      set({ pendingTarget: null });
    }
    return target;
  },
}));

export function requestMemoryWorkbenchScope(
  scope: MemoryScopeId,
  target?: MemoryTargetContext | null,
): void {
  useMemoryWorkbenchNavigationStore.getState().requestScope(scope, target ?? null);
}
