import { create } from 'zustand';

export interface SearchTarget {
  workspaceId: string;
  workspacePath: string;
  sessionId: string;
  turnId: string;
  nonce: number;
}

export const useSearchTarget = create<{ target: SearchTarget | null }>(() => ({ target: null }));
let sequence = 0;

export function revealTurn(target: Omit<SearchTarget, 'nonce'>) {
  useSearchTarget.setState({ target: { ...target, nonce: ++sequence } });
}

export function clearSearchTarget(nonce: number) {
  if (useSearchTarget.getState().target?.nonce === nonce) useSearchTarget.setState({ target: null });
}
