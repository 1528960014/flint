/**
 * Shared store contracts for the decomposed FlowChat store modules.
 *
 * Type-only module: keeps the module graph acyclic between FlowChatStore and
 * its extracted streaming/* modules. Extracted from FlowChatStore (Milestone 3A).
 */

import type { DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import type { SessionRecordReplica } from '../session-stream/SessionRecordReplica';
import type { RelaySessionHistory } from '../services/RelaySessionHistory';
import type {
  SessionInfo,
  PendingUserQuestionSnapshot,
} from '@/infrastructure/api/service-api/AgentAPI';
import type {
  DialogTurn,
  FlowChatState,
  SessionContextRestoreState,
  SessionHistoryViewState,
} from '../types/flow-chat';
import type { SessionMetadata } from '@/shared/types/session-history';
import type { SessionMetadataPage } from '@/infrastructure/api/service-api/SessionAPI';

export type RemoveSessionOptions = {
  nextActiveSessionId?: string | null;
};


export interface FullHistoryHydrationReleaseOptions {
  immediate?: boolean;
  reason?: string;
}

export interface MetadataListRequest {
  promise: Promise<void>;
  completedAtMs?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface MetadataPageRequest {
  promise: Promise<SessionMetadataPage>;
  completedAtMs?: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface SessionMetadataModelConfig {
  models: any[];
  defaultModels: Record<string, string>;
}

export interface FullHistoryHydrationRequest {
  surfaceId: DeviceSurfaceId;
  sessionId: string;
  remote: boolean;
  requireActiveSession: boolean;
  sessionTraceId: string;
  promise: Promise<void>;
  cancel?: () => void;
  startNow?: () => void;
  releaseAfterInitialPaint?: (options?: FullHistoryHydrationReleaseOptions) => void;
}

export interface CompleteSessionHistoryLoadRequest {
  sessionId: string;
  workspaceId: string;
  remoteConnectionId?: string;
  remoteSshHost?: string;
  includeInternal?: boolean;
  requireActiveSession?: boolean;
  startImmediately?: boolean;
  initialSessionTraceId: string;
  expectedDialogTurnIds: string[];
}

export interface DeferredFullHistoryProjection {
  remote: boolean;
  requireActiveSession: boolean;
  expectedDialogTurnIds: string[];
  dialogTurns: DialogTurn[];
  contextRestoreState: SessionContextRestoreState;
  restoredSessionInfo?: SessionInfo;
  restoredLastUserDialogMode?: string;
}


export interface SelectorListener<T = any> {
  selector: (state: FlowChatState) => T;
  callback: (selected: T) => void;
  isEqual: (a: T, b: T) => boolean;
  lastValue: T | undefined;
  hasLastValue: boolean;
}

/**
 * One device's world.
 *
 * Sessions and their history projections are addressed by session id and
 * workspace path, and neither is unique across devices — the same repository is
 * routinely open at the same path on two machines. Each surface therefore keeps
 * its own container, and a switch *selects* one instead of destroying it: the
 * device you return to still has its sessions, and reconciliation repairs them
 * instead of reloading from nothing.
 */
export interface SurfaceStateContainer {
  readonly surfaceId: DeviceSurfaceId;
  state: FlowChatState;
  readonly sessionHistoryViews: Map<string, SessionHistoryViewState>;
  readonly sessionHistoryTurnAccessTimes: Map<string, Map<number, number>>;
  readonly deferredFullHistoryProjections: Map<string, DeferredFullHistoryProjection>;
  readonly fullHistoryProjectionApplyRequests: Set<string>;
  readonly pendingRemoveSessionOptions: Map<string, RemoveSessionOptions>;
  readonly userQuestionSnapshotRevisions: Map<string, number>;
  readonly relayQuestionMailboxes: Map<string, PendingUserQuestionSnapshot>;
  readonly relayMailboxVersions: Map<string, number>;
  readonly relayRecordVersions: Map<string, number>;
  readonly relayMailboxReads: Map<string, Promise<void>>;
  readonly relaySessionRecords: Map<string, SessionRecordReplica>;
  /** Turns the replica changed that the rendered session does not reflect yet. */
  readonly relayPendingRecordTurns: Map<string, Set<string>>;
  /** Sessions rebuilding from a restarted host stream until its replay is ready. */
  readonly relayResyncingSessions: Set<string>;
  readonly relaySessionHistory: Map<string, RelaySessionHistory>;
  /**
   * Sessions projected from a background device's catalog while this surface
   * was not rendered. They carry no history or state machine yet; the first
   * metadata pass after activation rebuilds them through the normal path.
   */
  readonly seededSessions: Map<string, SeededSessionRecord>;
}

export interface SeededSessionRecord {
  metadata: SessionMetadata;
  workspaceId: string;
  workspacePath: string;
  remoteConnectionId?: string;
  remoteSshHost?: string;
}

/** One workspace page of a background device's catalog. */
