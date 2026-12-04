import { create } from 'zustand';
import { checkpointApi } from './checkpointApi';
import type {
  CheckpointSnapshot,
  TurnCheckpointCapabilities,
  TurnCheckpointSummary,
} from './types';

interface CheckpointStoreState {
  bySession: Readonly<Record<string, CheckpointSnapshot>>;
  loadCheckpoints: (
    sessionId: string,
    request: { workspaceId?: string; workspacePath?: string },
    force?: boolean,
  ) => Promise<void>;
  truncateFromTurnIndex: (sessionId: string, boundaryTurnIndex: number) => void;
  resetSession: (sessionId: string) => void;
  resetAll: () => void;
}

const EMPTY_CAPABILITIES: TurnCheckpointCapabilities = {};

export const EMPTY_CHECKPOINT_SNAPSHOT: CheckpointSnapshot = {
  status: 'idle',
  checkpointsByTurn: {},
  capabilities: EMPTY_CAPABILITIES,
};

const loadGeneration = new Map<string, number>();

function indexByTurn(
  checkpoints: readonly TurnCheckpointSummary[],
): Record<string, TurnCheckpointSummary> {
  const byTurn: Record<string, TurnCheckpointSummary> = {};
  for (const checkpoint of checkpoints) {
    // Rewind restores the start of the turn, not its end.
    if (byTurn[checkpoint.turnId]?.boundary !== 'before_turn') {
      byTurn[checkpoint.turnId] = checkpoint;
    }
  }
  return byTurn;
}

export const useCheckpointStore = create<CheckpointStoreState>((set, get) => ({
  bySession: {},

  loadCheckpoints: async (sessionId, request, force = false) => {
    const current = get().bySession[sessionId];
    if (!force && current?.status === 'loading') return;
    if (!force && current?.status === 'ready') return;

    const generation = (loadGeneration.get(sessionId) ?? 0) + 1;
    loadGeneration.set(sessionId, generation);
    set(state => ({
      bySession: {
        ...state.bySession,
        [sessionId]: {
          ...(state.bySession[sessionId] ?? EMPTY_CHECKPOINT_SNAPSHOT),
          status: 'loading',
          error: undefined,
        },
      },
    }));

    try {
      const result = await checkpointApi.getTurnCheckpoints({
        sessionId,
        workspaceId: request.workspaceId,
        workspacePath: request.workspacePath,
      });
      if (loadGeneration.get(sessionId) !== generation) return;
      set(state => ({
        bySession: {
          ...state.bySession,
          [sessionId]: {
            status: result.available ? 'ready' : 'unsupported',
            checkpointsByTurn: result.available ? indexByTurn(result.checkpoints) : {},
            capabilities: result.capabilities,
          },
        },
      }));
    } catch (error) {
      if (loadGeneration.get(sessionId) !== generation) return;
      set(state => ({
        bySession: {
          ...state.bySession,
          [sessionId]: {
            status: 'error',
            checkpointsByTurn: {},
            capabilities: EMPTY_CAPABILITIES,
            error: error instanceof Error ? error.message : String(error),
          },
        },
      }));
    }
  },

  truncateFromTurnIndex: (sessionId, boundaryTurnIndex) => {
    const current = get().bySession[sessionId];
    if (!current) return;
    const checkpointsByTurn = Object.fromEntries(
      Object.entries(current.checkpointsByTurn).filter(
        ([, checkpoint]) => checkpoint.turnIndex < boundaryTurnIndex,
      ),
    );
    set(state => ({
      bySession: {
        ...state.bySession,
        [sessionId]: { ...current, checkpointsByTurn },
      },
    }));
  },

  resetSession: sessionId => {
    loadGeneration.delete(sessionId);
    set(state => {
      const bySession = { ...state.bySession };
      delete bySession[sessionId];
      return { bySession };
    });
  },

  resetAll: () => {
    loadGeneration.clear();
    set({ bySession: {} });
  },
}));

export function selectCheckpointSnapshot(
  sessionId: string | undefined,
): (state: CheckpointStoreState) => CheckpointSnapshot {
  return state => (
    sessionId ? state.bySession[sessionId] ?? EMPTY_CHECKPOINT_SNAPSHOT : EMPTY_CHECKPOINT_SNAPSHOT
  );
}

export function selectTurnCheckpoint(
  sessionId: string | undefined,
  turnId: string | undefined,
): (state: CheckpointStoreState) => TurnCheckpointSummary | undefined {
  return state => {
    if (!sessionId || !turnId) return undefined;
    return state.bySession[sessionId]?.checkpointsByTurn[turnId];
  };
}
