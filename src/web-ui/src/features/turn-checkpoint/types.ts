/**
 * Wire types for the M12 turn-checkpoint / scoped-rewind IPC.
 *
 * These names mirror the Rust contract documented in the M12 blueprint:
 * checkpoints are captured per user turn, `boundary` says whether the record
 * describes the state before or after that turn, and `quality` tells the UI how
 * much of the working tree the checkpoint can restore.
 */

export type TurnCheckpointBoundary = 'before_turn' | 'after_turn';

/**
 * `exact` restores every session-touched path, `trackedOnly` restores tracked
 * paths plus recorded untracked files, `unavailable` is a conversation-only
 * marker that must not promise file restoration.
 */
export type TurnWorkspaceCheckpointQuality = 'exact' | 'trackedOnly' | 'unavailable';

export type RewindWorkspaceScope = 'conversation' | 'conversationAndWorkspace';

export interface TurnCheckpointSummary {
  checkpointId: string;
  sessionId: string;
  turnId: string;
  turnIndex: number;
  boundary: TurnCheckpointBoundary;
  capturedAtMs: number;
  quality: TurnWorkspaceCheckpointQuality;
  gitHead?: string;
  checkpointCommit?: string;
  omittedPaths?: string[];
}

export interface TurnCheckpointCapabilities {
  /** Whether `rewind_session_to_turn` accepts `workspaceScope: 'conversation'`. */
  conversationOnlyRewind?: boolean;
}

export interface ListTurnCheckpointsRequest {
  sessionId: string;
  workspaceId?: string;
  workspacePath?: string;
}

export interface ListTurnCheckpointsResult {
  checkpoints: TurnCheckpointSummary[];
  capabilities?: TurnCheckpointCapabilities;
}

export type AgentSessionComposerUpdate =
  | { kind: 'preserve' }
  | { kind: 'clear' }
  | { kind: 'replace'; text: string };

export interface RewindSessionToTurnRequest {
  sessionId: string;
  workspaceId?: string;
  workspacePath?: string;
  targetTurnId: string;
  workspaceScope: RewindWorkspaceScope;
  expectedStorageTurnIndex?: number;
  expectedCatalogRevision?: string;
}

export interface RewindSessionToTurnCompleted {
  status: 'completed';
  sessionId: string;
  retiredTurnIds: string[];
  restoredFiles: string[];
  composer: AgentSessionComposerUpdate;
  boundaryStorageTurnIndex?: number;
  workspaceCheckpointTruncated?: boolean;
  undoSnapshotId?: string;
}

export interface RewindSessionToTurnRecoveryRequired {
  status: 'recovery_required';
  mutationId: string;
  affectedFiles: string[];
  reason: string;
}

export type RewindSessionToTurnResult =
  | RewindSessionToTurnCompleted
  | RewindSessionToTurnRecoveryRequired;

/** Result after the UI layer has selected the scoped IPC or the legacy path. */
export type RewindExecutionResult =
  | {
      transport: 'checkpoint';
      status: 'completed';
      retiredTurnIds: string[];
      restoredFiles: string[];
      composer: AgentSessionComposerUpdate;
      boundaryStorageTurnIndex?: number;
      undoSnapshotId?: string;
    }
  | {
      transport: 'legacy';
      status: 'completed';
      retiredTurnIds: string[];
      restoredFiles: string[];
      composer: AgentSessionComposerUpdate;
      fromTurnIndex: number;
    }
  | RewindSessionToTurnRecoveryRequired;

export interface CheckpointSnapshot {
  status: 'idle' | 'loading' | 'ready' | 'unsupported' | 'error';
  checkpointsByTurn: Readonly<Record<string, TurnCheckpointSummary>>;
  capabilities: TurnCheckpointCapabilities;
  error?: string;
}
