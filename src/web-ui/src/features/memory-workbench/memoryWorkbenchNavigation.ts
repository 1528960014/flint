import { create } from 'zustand';
import type { MemoryScopeId } from './types';

interface MemoryWorkbenchNavigationState {
  pendingScope: MemoryScopeId | null;
  requestScope: (scope: MemoryScopeId) => void;
  consumeScope: () => MemoryScopeId | null;
}

export const useMemoryWorkbenchNavigationStore = create<MemoryWorkbenchNavigationState>((set, get) => ({
  pendingScope: null,
  requestScope: (scope) => set({ pendingScope: scope }),
  consumeScope: () => {
    const scope = get().pendingScope;
    if (scope !== null) {
      set({ pendingScope: null });
    }
    return scope;
  },
}));

export function requestMemoryWorkbenchScope(scope: MemoryScopeId): void {
  useMemoryWorkbenchNavigationStore.getState().requestScope(scope);
}
