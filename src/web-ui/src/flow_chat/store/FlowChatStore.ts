import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { isOutcomeUnknownError } from '@/infrastructure/api/errors/TauriCommandError';
import { forgetAgentCanvasSession, removeBtwSessionFromAgentCanvas } from '@/app/components/panels/content-canvas/stores/canvasStore';
import { resolveLegacySessionWorkspace } from '@/infrastructure/api/service-api/legacyWorkspaceCompatibility';
import { externalHistoryFromMetadata } from '../utils/externalHistory';
import { shouldIncludeInternalSession } from '../utils/internalSession';
import {
  isInternalHistoryRecord, isInternalNavigationSession, isInternalRuntimeSessionId,
  isPublishedHistoryRecord, publishedSessionPage,
} from '@/app/components/NavPanel/sessionCatalogVisibility';
/**
 * Flow Chat global state store
 * Prevents state loss when components remount
 */

import {
  FlowChatState,
  Session,
  DialogTurn,
  ModelRound,
  FlowItem,
  FlowToolItem,
  FlowImageAnalysisItem,
  ImageAnalysisResult,
  AnyFlowItem,
  AcpContextUsage,
  ActiveTurnRenderRange,
  LoadedTurnRange,
  LoadedTurnRangeSource,
  SessionConfig,
  SessionContextRestoreState,
  SessionHistoryViewState,
  SessionHistoryPresentation,
  SessionHistoryState,
  TokenUsage,
} from '../types/flow-chat';
import { createLogger } from '@/shared/utils/logger';
import { mergePublishedFigures } from '@/tools/visualize/writeSnapshot';
import { recordHistogramSample, recordStoreWrite } from '@/infrastructure/diagnostics';
import { optimisticTurnAdoptionKey } from '../utils/optimisticTurnAdoption';
import { finishSubmittedMessagePreview } from '../services/submittedMessagePresentation';
import {
  isRemoteTraceContext,
  markPhaseAfterAnimationFrames,
  startupTrace,
} from '@/shared/utils/startupTrace';
import { elapsedMs, nowMs } from '@/shared/utils/timing';
import { isSurfaceReconcileEnabled } from '@/infrastructure/peer-device/deviceSurfaceReconcile';
import { SessionRecordReplica, type SessionRecord } from '@/flow_chat/session-stream/SessionRecordReplica';
import { RelaySessionHistory } from '../services/RelaySessionHistory';
import { stateMachineManager } from '../state-machine';
import { estimateRetainedBytes, resourceBudget } from '@/shared/utils/resourceBudget';
import { ProcessingPhase, SessionExecutionState } from '../state-machine/types';
import { isTurnAwaitingRecovery } from '../utils/interruptedTurnRecovery';
import { isUnmaterializedSessionDraft } from '../utils/sessionDraft';
import { isBtwSessionDraft } from '../utils/modelSelectionTarget';
import { sessionActivityStore } from './sessionActivityStore';
import {
  getActiveSurfaceId,
  getActiveSurfaceScope,
  isSurfaceChangedError,
  onSurfaceActivated,
  surfaceScopedKey,
  type DeviceSurfaceId,
  type SurfaceScope,
} from '@/infrastructure/peer-device/deviceSurface';
import {
  isRuntimeSessionAttachmentInFlight,
  isRuntimeSessionProjectionStale,
  markRuntimeSessionProjectionStale,
} from '@/infrastructure/peer-device/runtimeSessionEventGate';
import { i18nService } from '@/infrastructure/i18n/core/I18nService';
import type {
  DialogTurnData,
  SessionContextUsage,
  SessionActivitySummary,
  SessionKind,
  SessionLastTurn,
  SessionMetadata,
  SessionTurnCatalog,
} from '@/shared/types/session-history';
import {
  agentAPI,
  type LoadSessionTurnWindowResponse,
  type PendingUserQuestionSnapshot,
  type SessionRuntimeEventSnapshot,
  type SessionInfo as AgentSessionInfo,
  type SessionViewRestoreTiming,
} from '@/infrastructure/api/service-api/AgentAPI';
import type { SessionCatalogQuery, SessionMetadataPage } from '@/infrastructure/api/service-api/SessionAPI';
import {
  deriveLastFinishedAtFromMetadata,
  deriveSessionRelationshipFromMetadata,
  normalizeSessionRelationship,
} from '../utils/sessionMetadata';
import { sessionOwningWorkspaceId } from '../utils/sessionOrdering';
import { sessionProjectWorkspacePath } from '../utils/sessionWorkspace';
import type { SessionTitleDescriptor } from '../utils/sessionTitle';
import { isAcpAgentType, isAcpFlowSession } from '../utils/acpSession';
import {
  deriveSessionTitleState,
  deriveSessionTitleStateFromMetadata,
  freezeSessionTitleState,
} from '../utils/sessionTitle';
import {
  settleDialogTurnToTerminalStatus,
  settleInterruptedDialogTurn,
} from '../utils/dialogTurnStability';
import type { WorkspaceInfo } from '@/shared/types';
import { sessionMatchesWorkspace } from '../utils/workspaceScope';
import { useBackgroundSubagentActivityStore } from './backgroundSubagentActivityStore';
import { useCheckpointStore } from '@/features/turn-checkpoint/useCheckpointStore';
import { askUserQuestionDraftStore } from './askUserQuestionDraftStore';
import { sessionComposerStore } from './sessionComposerStore';
import { completeSessionMutationReconciliation } from './sessionMutationStore';
import { recordHistorySessionDiagnosticEvent } from '../services/historySessionDiagnostics';
import { liveSessionInteractionStore } from '../services/liveSessionInteractionStore';
import {
  isDispatchJobTerminal,
  isNonLocalDispatchTarget,
} from '@/features/dispatch/types';
import { resolveSessionDriverId } from '../session-drivers/resolve';
import {
  isProvisionalUsageReportTurn,
  indexOfDialogTurn,
  isProjectedSessionEmpty,
  canonicalSessionTurns,
  lastUserDialogTurn,
  localTurnCatalogRevision,
  projectedSessionTurnCount,
  resolveDialogTurnIdentity,
  resolveStorageTurnIndex,
} from '../utils/flowChatTurnIdentity';
import {
  coerceRuntimeEventSnapshot,
  asRuntimeReplayTurn,
  compareDialogTurnOrder,
  dispatchTerminalTurnStatus,
  isBackendSessionActivelyProcessing,
  isSettledTurnStatus,
  normalizeLiveTurnStatus,
  persistedReadMayReplaceTurn,
  preserveClientDerivedDisplayItems,
  preserveLiveTurnMetrics,
  reconcilePendingUserQuestionSnapshot,
} from './streaming/streamReconciliation';
import { synchronizeRoundAttempts } from './streaming/roundAttempts';
import {
  areStringArraysEqual,
  historicalSessionInitialTailTurnCount,
  isSessionRestoreTransportError,
  isUnsupportedTauriCommandError,
  mergeLoadedTurnRanges,
  mergeOrdinalIntervals,
  ordinalDistanceFromIntervals,
  ordinalIsInIntervals,
  restoreCommandSupportKey,
  resolveRestoredAgentType,
  scheduleHistoricalSessionFullHydrate,
  scheduleLocalHistoricalSessionFullHydrate,
  selectExtendedHistoryPresentationRange,
  selectPreferredTurnCatalog,
  selectTargetHistoryPresentationRange,
  sessionViewRestoreTimingTraceFields,
  sliceLoadedTurnRange,
  startsWithStringArray,
  subtractOrdinalIntervals,
  surfaceOfScopedKey,
  truncateTurnCatalog,
} from './streaming/historyWindows';
import {
  applyBatchModelRoundItemUpdates,
  appendModelRoundItem,
  applyModelRoundItemUpdate,
  findToolItemInTurn,
} from './streaming/modelRoundItems';
import { convertPersistedTurnsToDialogTurns } from './streaming/dialogTurnConversion';
import {
  adoptPersistedMetadataIntoPlaceholder,
  createSurfaceStateContainer,
  currentTokenUsageAfterSourceRemoval,
  DEFAULT_SEEDED_CONTEXT_TOKENS,
  deriveRestoredCurrentTokenUsage,
  dispatchObserverOwnsSession,
  EMPTY_SESSION_MAP,
  isTerminalRelayTurnStatus,
  legacySessionWorkspaceCandidates,
  logPersistedDispatchMetadataOverlap,
  persistedCurrentContextUsageValue,
  persistedSessionRemoteScope,
  persistedUnreadReceipt,
  reconcileRestoreViewCurrentTokenUsage,
  sameDispatchTargetIdentity,
  sessionFromPersistedMetadata,
} from './streaming/sessionProjection';
import type {
  CompleteSessionHistoryLoadRequest,
  DeferredFullHistoryProjection,
  FullHistoryHydrationReleaseOptions,
  FullHistoryHydrationRequest,
  MetadataListRequest,
  MetadataPageRequest,
  RemoveSessionOptions,
  SelectorListener,
  SessionMetadataModelConfig,
  SeededSessionRecord,
  SurfaceStateContainer,
} from './storeTypes';
import type { BackgroundSessionPage } from './streaming/sessionProjection';
export type { BackgroundSessionPage };


const log = createLogger('FlowChatStore');

/**
 * Records that can own a pre-ID session projection. A linked worktree may be
 * known to the host without being opened, so recent records are candidates too.
 */
const METADATA_LIST_RECENT_DEDUPE_TTL_MS = 1000;
/** Turns a session keeps in memory when the history budget evicts it. */
const RESIDENT_TAIL_TURN_COUNT = 3;
const HISTORICAL_SESSION_PREVIOUS_WINDOW_TURN_COUNT = 12;
const PEER_SESSION_REFRESH_TAIL_TURN_COUNT = 3;
const SETTLED_TURN_RECONCILE_TAIL_TURN_COUNT = 1;
const SESSION_TURN_WINDOW_DEFAULT_BEFORE = 4;
const SESSION_TURN_WINDOW_DEFAULT_AFTER = 12;
const SESSION_HISTORY_PRESENTATION_HARD_TURN_BUDGET = 64;
const SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT = 16;
const SESSION_HISTORY_LOADED_RANGE_CACHE_SOFT_TURN_BUDGET = 48;
const SESSION_HISTORY_LOADED_RANGE_CACHE_HARD_TURN_BUDGET = 64;
const MAX_DEFERRED_FULL_HISTORY_PROJECTIONS = 3;

export interface PeerSessionSnapshotRefreshResult {
  applied: boolean;
  backendState: string;
  latestTurnId?: string;
  latestTurnStatus?: DialogTurn['status'];
  /** Present whenever the host sent a valid journal and this surface is still current. */
  runtimeEventSnapshot?: SessionRuntimeEventSnapshot;
  /** False when the rendered projection already includes this cursor. */
  runtimeEventReplayRequired?: boolean;
  /** Applied after Runtime event replay so the blocking card binds to its tool. */
  pendingUserQuestions?: PendingUserQuestionSnapshot;
}

export interface DispatchSnapshotApplyResult {
  applied: boolean;
  cursor: number;
}

export interface LoadSessionTurnWindowOptions {
  before?: number;
  after?: number;
  includeInternal?: boolean;
  source?: Exclude<LoadedTurnRangeSource, 'initial-tail' | 'live'>;
}

import type { SessionHistoryWindowDirection } from './streaming/historyWindows';
export type { SessionHistoryWindowDirection };

export interface SessionTurnOrdinalRange {
  startOrdinal: number;
  endOrdinalExclusive: number;
}

export type SessionTurnWindowLoadResult = {
  status: 'ready' | 'stale' | 'not-found' | 'unsupported';
  sessionId: string;
  targetOrdinal: number;
  targetTurnId?: string;
  navigationGeneration: number;
  isCurrent: boolean;
  cacheHit: boolean;
  range?: LoadedTurnRange;
  catalog?: SessionTurnCatalog;
  fallbackRequested?: boolean;
};

interface OrdinalInterval {
  startOrdinal: number;
  endOrdinalExclusive: number;
}

interface SessionTurnWindowProtection extends OrdinalInterval {
  surfaceId: DeviceSurfaceId;
  sessionId: string;
  retainCount: number;
}

const STREAMING_CONTENT_ONLY_UPDATE_KEYS = new Set<string>([
  'content',
  'isStreaming',
  '_paramsBuffer',
  '_genUIStream',
  '_progressMessage',
  '_progressPercentage',
  '_progressLogs',
  'partialParams',
  'toolCall',
  '_contentSize',
  'isParamsStreaming',
]);

function isStreamingContentOnlyItemUpdate(updates: Partial<FlowItem>): boolean {
  const keys = Object.keys(updates);
  return keys.length > 0 && keys.every(key => STREAMING_CONTENT_ONLY_UPDATE_KEYS.has(key));
}

export class FlowChatStore {
  private static instance: FlowChatStore;
  private surfaceContainers = new Map<DeviceSurfaceId, SurfaceStateContainer>();
  private listeners: Set<(state: FlowChatState) => void> = new Set();
  private selectorListeners: Set<SelectorListener> = new Set();
  private silentMode = false;
  private stateBatchDepth = 0;
  private stateBatchInitialState?: FlowChatState;
  private stateBatchRestoreSilentMode = false;
  /**
   * Request dedup and negotiated capabilities outlive the switch that stranded
   * them, so their keys carry the surface instead of the container: an entry
   * created under one activation is still reaped correctly after another one
   * takes over.
   */
  private metadataListRequests = new Map<string, MetadataListRequest>();
  private metadataPageRequests = new Map<string, MetadataPageRequest>();
  private loadedMetadataWorkspaces = new Set<string>();
  /** Model context windows are shared by every metadata page on one surface. */
  private sessionMetadataModelConfigRequests = new Map<string, Promise<SessionMetadataModelConfig>>();
  private sessionMetadataModelConfigUnsubscribe?: () => void;
  /** Announced switches, for the window before a surface activation lands. */
  private detachedSurfaceGeneration = 0;
  private fullHistoryHydrationRequests = new Map<string, FullHistoryHydrationRequest>();
  private sessionHistoryAccessClock = 0;
  private readonly persistedHistoryTurns = new WeakSet<DialogTurn>();
  private readonly persistedHistoryTurnIds = new Map<string, Set<string>>();
  private readonly historyTurnBytes = new WeakMap<DialogTurn, number>();
  private readonly liveTurnBytesCache = new Map<string, { bytes: number; measuredAt: number }>();
  private readonly historyResidency = new Map<string, {
    key: object;
    dialogTurns: DialogTurn[];
    ranges: SessionHistoryViewState['loadedRanges'] | undefined;
    lastUsedAt: number;
  }>();
  private readonly historyLeases = new Map<string, number>();
  private historyBudgetTimer: ReturnType<typeof setTimeout> | undefined;
  private sessionTurnWindowRequests = new Map<string, Promise<LoadSessionTurnWindowResponse>>();
  /** Requested intervals remain protected until every deduplicated caller processes the response. */
  private sessionTurnWindowProtections = new Map<string, SessionTurnWindowProtection>();
  private unsupportedRestoreCommands = new Set<string>();
  private unreadRevision = 0;
  private navStatusRevision = 0;
  private streamingUnreadSkipDepth = 0;
  private streamingNavSkipDepth = 0;
  private onPersistUnreadCompletion?: (sessionId: string, value: 'completed' | 'error' | 'interrupted' | undefined, receipt?: SessionLastTurn) => void;

  private constructor() {
    this.clearOldStorage();
    // Selecting another surface swaps the whole visible state; subscribers keep
    // rendering the previous device's sessions until they are told.
    onSurfaceActivated(() => {
      for (const container of this.surfaceContainers.values()) {
        for (const subscription of container.relaySessionHistory.values()) subscription.close();
        container.relaySessionHistory.clear();
      }
      this.sessionMetadataModelConfigRequests.clear();
      this.unreadRevision += 1;
      this.navStatusRevision += 1;
      this.notifyListeners();
    });
  }

  private get activeSurface(): SurfaceStateContainer {
    const surfaceId = getActiveSurfaceId();
    const existing = this.surfaceContainers.get(surfaceId);
    if (existing) {
      return existing;
    }
    const created = createSurfaceStateContainer(surfaceId);
    this.surfaceContainers.set(surfaceId, created);
    return created;
  }

  private get state(): FlowChatState {
    return this.activeSurface.state;
  }

  private set state(next: FlowChatState) {
    this.activeSurface.state = next;
  }

  private get sessionHistoryViews(): Map<string, SessionHistoryViewState> {
    return this.activeSurface.sessionHistoryViews;
  }

  /** Per-ordinal recency survives adjacent range merges and enables stable range slicing. */
  private get sessionHistoryTurnAccessTimes(): Map<string, Map<number, number>> {
    return this.activeSurface.sessionHistoryTurnAccessTimes;
  }

  private get deferredFullHistoryProjections(): Map<string, DeferredFullHistoryProjection> {
    return this.activeSurface.deferredFullHistoryProjections;
  }

  private get fullHistoryProjectionApplyRequests(): Set<string> {
    return this.activeSurface.fullHistoryProjectionApplyRequests;
  }

  private get pendingRemoveSessionOptions(): Map<string, RemoveSessionOptions> {
    return this.activeSurface.pendingRemoveSessionOptions;
  }

  private get userQuestionSnapshotRevisions(): Map<string, number> {
    return this.activeSurface.userQuestionSnapshotRevisions;
  }

  /** Key a store-level cache entry to the surface that asked for it. */
  private surfaceKey(...parts: Array<string | number | undefined | null>): string {
    return surfaceScopedKey(getActiveSurfaceId(), ...parts);
  }

  /** Records outlive a switch; only the rendered surface may observe its own. */
  private ownedByActiveSurface(record: { surfaceId: DeviceSurfaceId }): boolean {
    return record.surfaceId === getActiveSurfaceId();
  }

  private clearOldStorage(): void {
    try {
      const keysToRemove = [
        'openbitfun-flow-chat-state',
        'openbitfun-flow-chat-global',
        'openbitfun-session-ids'
      ];
      
      keysToRemove.forEach(key => {
        if (localStorage.getItem(key)) {
          localStorage.removeItem(key);
        }
      });

      Object.keys(localStorage).forEach(key => {
        if (key.startsWith('openbitfun-session-')) {
          localStorage.removeItem(key);
        }
      });
    } catch (error) {
      log.warn('Failed to clear old storage data', error);
    }
  }


  public static getInstance(): FlowChatStore {
    if (!FlowChatStore.instance) {
      FlowChatStore.instance = new FlowChatStore();
    }
    return FlowChatStore.instance;
  }

  public getState(): FlowChatState {
    return this.state;
  }

  /** A mounted transcript owns a lease; it never owns an inactive copy of its body. */
  public retainSessionHistory(sessionId: string): () => void {
    const key = this.surfaceKey(sessionId);
    this.historyLeases.set(key, (this.historyLeases.get(key) ?? 0) + 1);
    this.activeSurface.relaySessionHistory.get(sessionId)?.setVisible(true);
    this.followMountedRelaySession(sessionId);
    const resident = this.historyResidency.get(key);
    if (resident) { resident.lastUsedAt = Date.now(); resourceBudget.touch(resident.key); }
    let released = false;
    const surface = this.activeSurface;
    return () => {
      if (released) return;
      released = true;
      const count = (this.historyLeases.get(key) ?? 1) - 1;
      if (count > 0) this.historyLeases.set(key, count);
      else { this.historyLeases.delete(key); surface.relaySessionHistory.get(sessionId)?.setVisible(false); }
      const retained = this.historyResidency.get(key);
      if (retained) { retained.lastUsedAt = Date.now(); resourceBudget.touch(retained.key); }
      this.scheduleHistoryBudget();
    };
  }

  /**
   * A peer host streams a session's events only to a controller subscribed to
   * it, and peer session refresh subscribes only the active session. A mounted
   * transcript beside it (side question, review, or subagent pane, docked
   * chat) would otherwise show no live progress, including after the device
   * switch that closes every subscription. Opening one is idempotent and
   * replays from the host's records; it closes with the session or the device.
   */
  private followMountedRelaySession(sessionId: string): void {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local' || surface.relaySessionHistory.has(sessionId)) return;
    // Peer session refresh owns the active session, including deferring its
    // read while a device switch is still choosing the tab to show.
    if (surface.state.activeSessionId === sessionId) return;
    const session = surface.state.sessions.get(sessionId);
    if (!session || isUnmaterializedSessionDraft(session)) return;
    // The host knows a side question only once its first question is sent;
    // that submission opens the subscription itself.
    if (isBtwSessionDraft(session) && !session.btwOrigin?.requestId) return;
    // Historical shells keep their existing hydration owner.
    if (session.isHistorical && session.historyState === 'metadata-only') return;
    if (resolveSessionDriverId(sessionId, session) !== 'local') return;
    void this.loadRelaySessionHistory(sessionId).catch(error => {
      log.warn('Mounted peer session subscription failed', { sessionId, error });
    });
  }

  public markDialogTurnPersisted(sessionId: string, turnId: string, savedTurn?: DialogTurn): void {
    if (!sessionId || !turnId) return;
    if (savedTurn) {
      const turns = this.state.sessions.get(sessionId)?.dialogTurns;
      // An acknowledgement of an older (or partial) checkpoint cannot make a
      // newer body with the same id safe to unload.
      if (!isTerminalRelayTurnStatus(savedTurn.status) || !turns
        || turns[indexOfDialogTurn(turns, turnId)] !== savedTurn) return;
      this.persistedHistoryTurns.add(savedTurn);
      this.scheduleHistoryBudget();
    }
    const key = this.surfaceKey(sessionId);
    let ids = this.persistedHistoryTurnIds.get(key);
    if (!ids) {
      ids = new Set<string>();
      this.persistedHistoryTurnIds.set(key, ids);
    }
    ids.add(turnId);
  }

  private isTurnEvictableFromMemory(surfaceSessionKey: string, session: Session, turn: DialogTurn): boolean {
    // Only terminal turns are safe to drop and reload from disk.
    if (turn.status !== 'completed' && turn.status !== 'cancelled' && turn.status !== 'error') {
      return false;
    }
    if (this.persistedHistoryTurns.has(turn)) {
      return true;
    }
    if (this.persistedHistoryTurnIds.get(surfaceSessionKey)?.has(turn.id)) {
      return true;
    }
    if (turn.userMessage?.metadata?.acpRuntimeOwnsHistory === true) {
      return true;
    }
    if (session.turnCatalog?.entries?.some(entry => entry.turnId === turn.id)) {
      return true;
    }
    return false;
  }

  private estimateTurnBytesCached(turn: DialogTurn, sessionKey: string): number {
    let size = this.historyTurnBytes.get(turn);
    if (size !== undefined) return size;
    const isTerminal = turn.status === 'completed' || turn.status === 'cancelled' || turn.status === 'error';
    const liveKey = JSON.stringify([sessionKey, turn.id]);
    if (isTerminal) {
      // Equal IDs/status/round counts do not imply equal attachment or tool
      // bodies. Only the WeakMap's exact immutable object is a size receipt.
      this.liveTurnBytesCache.delete(liveKey);
    } else {
      const now = Date.now();
      const liveCached = this.liveTurnBytesCache.get(liveKey);
      if (liveCached && now - liveCached.measuredAt < 5000) {
        this.historyTurnBytes.set(turn, liveCached.bytes);
        return liveCached.bytes;
      }
    }
    size = estimateRetainedBytes(turn);
    this.historyTurnBytes.set(turn, size);
    if (!isTerminal) {
      if (this.liveTurnBytesCache.size >= 256) {
        const firstKey = this.liveTurnBytesCache.keys().next().value;
        if (firstKey !== undefined) this.liveTurnBytesCache.delete(firstKey);
      }
      this.liveTurnBytesCache.set(liveKey, { bytes: size, measuredAt: Date.now() });
    }
    return size;
  }

  private scheduleHistoryBudget(): void {
    if (this.historyBudgetTimer !== undefined) return;
    this.historyBudgetTimer = setTimeout(() => {
      this.historyBudgetTimer = undefined;
      this.updateHistoryResidency();
      // Lease/hydration eligibility can change without either body array changing.
      resourceBudget.trim();
    }, 500);
  }

  private updateHistoryResidency(): void {
    const present = new Set<string>();
    for (const surface of this.surfaceContainers.values()) {
      for (const [sessionId, session] of surface.state.sessions) {
        const view = surface.sessionHistoryViews.get(sessionId);
        const ranges = view?.loadedRanges;
        if (!session.dialogTurns.length && !ranges?.length) continue;
        const id = surfaceScopedKey(surface.surfaceId, sessionId);
        const prior = this.historyResidency.get(id);
        if (prior && prior.dialogTurns === session.dialogTurns && prior.ranges === ranges) {
          present.add(id);
          continue;
        }
        // Both owners are immutable. Recount their union only when a body
        // owner changed, not for every cold transcript on every streaming tick.
        const turns = new Set(session.dialogTurns);
        for (const range of ranges ?? []) {
          for (const turn of range.turns) turns.add(turn);
        }
        if (!turns.size) continue;
        present.add(id);
        const resident = { key: prior?.key ?? {}, dialogTurns: session.dialogTurns, ranges, lastUsedAt: Date.now() };
        this.historyResidency.set(id, resident);
        let bytes = 0;
        for (const turn of turns) {
          bytes += this.estimateTurnBytesCached(turn, id);
        }
        resourceBudget.set(resident.key, {
          kind: 'history', bytes, lastUsedAt: resident.lastUsedAt,
          protectedReason: () => {
            const current = surface.state.sessions.get(sessionId);
            if (!current) return undefined;
            if (this.historyLeases.has(id)) return 'transcript';
            if (surface.surfaceId === getActiveSurfaceId() && surface.state.activeSessionId === sessionId) return 'selected-session';
            // Relay replicas and dispatch observers own live cursors, revisions
            // and mailboxes. Their optional prefetch is bounded separately.
            if (surface.surfaceId !== 'local' || dispatchObserverOwnsSession(sessionId, current)) return 'remote-owner';
            if (current.historyState !== 'ready') {
              // A locally created session stays "new" even after every turn is
              // on disk. Require exact body receipts, not inferred IDs/status.
              if (current.historyState !== 'new' || current.status !== 'idle' || current.isTransient
                || current.draft || current.externalPlaceholder || current.isPartial
                || !sessionOwningWorkspaceId(current) || !current.dialogTurns.length
                || !current.dialogTurns.every(turn => this.persistedHistoryTurns.has(turn))) return 'hydration';
            }
            const activity = sessionActivityStore.get(sessionId, surface.surfaceId)?.summary;
            if (activity && (activity.execution !== 'idle' || activity.pendingApprovals > 0
              || activity.pendingQuestions > 0)) return 'runtime-interaction';
            if (surface.deferredFullHistoryProjections.has(sessionId) || surface.fullHistoryProjectionApplyRequests.has(sessionId)
              || [...this.sessionTurnWindowProtections.values()].some(request => request.surfaceId === surface.surfaceId && request.sessionId === sessionId)
              || [...this.fullHistoryHydrationRequests.values()].some(request => request.surfaceId === surface.surfaceId && request.sessionId === sessionId)) return 'history-request';
            // Terminal turns backed by persisted reads, disk saves, catalog
            // entries or ACP runtime history remain reconstructable even after
            // shallow metadata updates replace their object identity.
            // Never evict a session with any active non-terminal turn.
            if (current.dialogTurns.some(turn => turn.status !== 'completed' && turn.status !== 'cancelled' && turn.status !== 'error')) {
              return 'live-or-unsaved';
            }
            const currentView = surface.sessionHistoryViews.get(sessionId);
            const currentCatalog = currentView?.catalog ?? current.turnCatalog ?? null;
            const currentTail = current.dialogTurns.filter(turn => !isProvisionalUsageReportTurn(turn))
              .slice(-RESIDENT_TAIL_TURN_COUNT);
            const currentTotal = projectedSessionTurnCount(current);
            const canStageOneTrim = Boolean(
              currentView &&
              currentCatalog &&
              currentTail.length > 0 &&
              currentTotal >= currentTail.length &&
              (current.dialogTurns.length > currentTail.length
                || (currentView.loadedRanges.some(range => range.turns.length > 0 && range.startOrdinal < currentTotal - currentTail.length))),
            );
            if (canStageOneTrim) {
              // Stage-1 eviction keeps `currentTail` intact and only drops older turns.
              // Do not let an unpersisted tail turn permanently pin dozens of older turns.
              const keptTailSet = new Set(currentTail);
              if (current.dialogTurns.some(turn => !keptTailSet.has(turn) && !this.isTurnEvictableFromMemory(id, current, turn))) {
                return 'live-or-unsaved';
              }
            } else if (current.dialogTurns.some(turn => !this.isTurnEvictableFromMemory(id, current, turn))) {
              return 'live-or-unsaved';
            }
            return undefined;
          },
          evict: () => {
            this.historyResidency.delete(id);
            const current = surface.state.sessions.get(sessionId);
            if (!current) return;
            // First eviction keeps the session's latest turns: reopening it
            // then shows them at once, exactly as a fresh tail restore would,
            // and older turns page in through its catalog. Only a session
            // already down to that tail (or without a catalog to page from)
            // drops to metadata.
            const view = surface.sessionHistoryViews.get(sessionId);
            const total = projectedSessionTurnCount(current);
            const tail = current.dialogTurns.filter(turn => !isProvisionalUsageReportTurn(turn))
              .slice(-RESIDENT_TAIL_TURN_COUNT);
            const hasMoreThanTail = current.dialogTurns.length > tail.length
              || (view?.loadedRanges.some(range => range.turns.length > 0 && range.startOrdinal < total - tail.length) ?? false);
            const catalog = view?.catalog ?? current.turnCatalog ?? null;
            if (current.historyState === 'ready' && view && catalog && tail.length > 0 && total >= tail.length && hasMoreThanTail) {
              surface.sessionHistoryViews.set(sessionId, {
                catalog,
                loadedRanges: [{
                  startOrdinal: total - tail.length, endOrdinalExclusive: total, turns: tail,
                  lastAccessedAt: Date.now(), source: 'initial-tail',
                }],
                activeRange: null,
                pendingTargetOrdinal: null,
                navigationGeneration: view.navigationGeneration,
              });
              surface.sessionHistoryTurnAccessTimes.delete(sessionId);
              const sessions = new Map(surface.state.sessions);
              sessions.set(sessionId, { ...current, dialogTurns: tail, isPartial: true, loadedTurnCount: tail.length });
              surface.state = { ...surface.state, sessions };
              // ResourceBudget removed the full body before this callback;
              // account the retained tail even if no more events ever arrive.
              this.scheduleHistoryBudget();
              if (surface.surfaceId === getActiveSurfaceId()) this.notifyListeners();
              return;
            }
            this.persistedHistoryTurnIds.delete(id);
            surface.sessionHistoryViews.delete(sessionId);
            surface.sessionHistoryTurnAccessTimes.delete(sessionId);
            const sessions = new Map(surface.state.sessions);
            sessions.set(sessionId, { ...current, dialogTurns: [], isHistorical: true,
              historyState: 'metadata-only', isPartial: true, loadedTurnCount: 0,
              ...(current.historyState === 'new' ? { totalTurnCount: total } : {}) });
            surface.state = { ...surface.state, sessions };
            if (surface.surfaceId === getActiveSurfaceId()) this.notifyListeners();
          },
        });
      }
    }
    for (const [id, resident] of this.historyResidency) {
      if (!present.has(id)) {
        resourceBudget.delete(resident.key);
        this.historyResidency.delete(id);
        this.persistedHistoryTurnIds.delete(id);
      }
    }
  }

  public getSessionHistoryViewState(sessionId: string): SessionHistoryViewState | undefined {
    const view = this.sessionHistoryViews.get(sessionId);
    if (!view) {
      return undefined;
    }
    return {
      ...view,
      loadedRanges: view.loadedRanges.map(range => ({
        ...range,
        turns: [...range.turns],
      })),
      activeRange: view.activeRange ? { ...view.activeRange } : null,
    };
  }

  public getSessionCanonicalTailRange(sessionId: string): SessionTurnOrdinalRange | null {
    const interval = this.getSessionHistoryTailProtectedIntervals(
      sessionId,
      this.sessionHistoryViews.get(sessionId),
    )[0];
    return interval ? { ...interval } : null;
  }

  public activateSessionHistoryWindow(
    sessionId: string,
    targetOrdinal: number,
    navigationGeneration: number,
  ): SessionHistoryPresentation | null {
    const view = this.sessionHistoryViews.get(sessionId);
    const normalizedTargetOrdinal = Math.max(0, Math.floor(targetOrdinal));
    if (
      this.state.activeSessionId !== sessionId
      || !view
      || view.navigationGeneration !== navigationGeneration
      || view.pendingTargetOrdinal !== normalizedTargetOrdinal
    ) {
      return null;
    }

    const loadedRange = view.loadedRanges.find(range =>
      range.startOrdinal <= normalizedTargetOrdinal
      && range.endOrdinalExclusive > normalizedTargetOrdinal
    );
    if (!loadedRange) {
      return null;
    }

    const selected = selectTargetHistoryPresentationRange(loadedRange, normalizedTargetOrdinal);
    const turns = sliceLoadedTurnRange(
      loadedRange,
      selected.startOrdinal,
      selected.endOrdinalExclusive,
    );
    if (!turns) {
      return null;
    }

    const targetTurn = turns[normalizedTargetOrdinal - selected.startOrdinal];
    const range: ActiveTurnRenderRange = {
      ...selected,
      targetTurnId: targetTurn?.id ?? null,
      mode: 'history-window',
    };
    this.touchSessionHistoryTurnRange(
      sessionId,
      loadedRange,
      selected.startOrdinal,
      selected.endOrdinalExclusive,
    );
    view.activeRange = range;
    view.pendingTargetOrdinal = null;
    this.pruneSessionLoadedTurnRanges(sessionId, view);
    return { range: { ...range }, turns: [...turns] };
  }

  public reactivateSessionHistoryWindow(
    sessionId: string,
    range: ActiveTurnRenderRange,
  ): SessionHistoryPresentation | null {
    const view = this.sessionHistoryViews.get(sessionId);
    if (
      this.state.activeSessionId !== sessionId
      || !view
      || range.mode !== 'history-window'
    ) {
      return null;
    }

    const loadedRange = view.loadedRanges.find(candidate =>
      candidate.startOrdinal <= range.startOrdinal
      && candidate.endOrdinalExclusive >= range.endOrdinalExclusive
    );
    if (!loadedRange) {
      return null;
    }

    const turns = sliceLoadedTurnRange(
      loadedRange,
      range.startOrdinal,
      range.endOrdinalExclusive,
    );
    if (!turns) {
      return null;
    }

    const targetTurnId = range.targetTurnId && turns.some(turn => turn.id === range.targetTurnId)
      ? range.targetTurnId
      : null;
    const nextRange: ActiveTurnRenderRange = {
      ...range,
      targetTurnId,
      mode: 'history-window',
    };
    view.navigationGeneration += 1;
    view.pendingTargetOrdinal = null;
    this.touchSessionHistoryTurnRange(
      sessionId,
      loadedRange,
      nextRange.startOrdinal,
      nextRange.endOrdinalExclusive,
    );
    view.activeRange = nextRange;
    this.pruneSessionLoadedTurnRanges(sessionId, view);
    return { range: { ...nextRange }, turns: [...turns] };
  }

  /** Restore a scalar reader bookmark through the existing cache and transport owner. */
  public async restoreSessionHistoryWindow(
    sessionId: string,
    range: ActiveTurnRenderRange,
    canApply: () => boolean = () => true,
  ): Promise<SessionHistoryPresentation | null> {
    const scope = getActiveSurfaceScope();
    if (!canApply()) return null;
    const cached = this.reactivateSessionHistoryWindow(sessionId, range);
    if (cached) return cached;
    const count = range.endOrdinalExclusive - range.startOrdinal;
    if (count <= 0 || range.mode !== 'history-window') return null;
    const release = this.retainSessionTurnWindowProtection(
      scope.key('reader-restore', sessionId, range.startOrdinal, range.endOrdinalExclusive),
      { sessionId, startOrdinal: range.startOrdinal, endOrdinalExclusive: range.endOrdinalExclusive },
    );
    try {
      // The normal reader caps each host request at 16 Turns; a remembered
      // presentation can span 64. Fill every gap without changing that IO cap.
      let cursor = range.startOrdinal;
      while (cursor < range.endOrdinalExclusive) {
        if (!canApply()) return null;
        let loaded = this.sessionHistoryViews.get(sessionId)?.loadedRanges.find(candidate =>
          candidate.startOrdinal <= cursor && candidate.endOrdinalExclusive > cursor);
        if (!loaded) {
          const result = await this.loadSessionTurnWindow(sessionId, cursor, {
            before: 0, after: range.endOrdinalExclusive - cursor, source: 'prefetch',
          });
          scope.assertCurrent('restore reader history window');
          if (!canApply()) return null;
          if (result.status === 'unsupported' && result.fallbackRequested) {
            await this.ensureSessionFullHistory(sessionId, 'restore-reader-window');
            scope.assertCurrent('restore compatible reader history window');
            if (!canApply()) return null;
          }
          loaded = this.sessionHistoryViews.get(sessionId)?.loadedRanges.find(candidate =>
            candidate.startOrdinal <= cursor && candidate.endOrdinalExclusive > cursor);
        }
        // An unavailable/mutated range is an explicit restore failure, never
        // a request loop or a silent jump back to the newest content.
        if (!loaded) return null;
        cursor = loaded.endOrdinalExclusive;
      }
      return this.reactivateSessionHistoryWindow(sessionId, range);
    } finally {
      release();
    }
  }

  public extendSessionHistoryWindow(
    sessionId: string,
    direction: SessionHistoryWindowDirection,
  ): SessionHistoryPresentation | null {
    const view = this.sessionHistoryViews.get(sessionId);
    const activeRange = view?.activeRange;
    if (
      this.state.activeSessionId !== sessionId
      || !view
      || !activeRange
      || activeRange.mode !== 'history-window'
    ) {
      return null;
    }

    const loadedRange = view.loadedRanges.find(range =>
      range.startOrdinal <= activeRange.startOrdinal
      && range.endOrdinalExclusive >= activeRange.endOrdinalExclusive
    );
    if (!loadedRange) {
      return null;
    }

    const selected = selectExtendedHistoryPresentationRange(loadedRange, activeRange, direction);
    const turns = sliceLoadedTurnRange(
      loadedRange,
      selected.startOrdinal,
      selected.endOrdinalExclusive,
    );
    if (!turns) {
      return null;
    }

    const targetTurnId = activeRange.targetTurnId && turns.some(turn => turn.id === activeRange.targetTurnId)
      ? activeRange.targetTurnId
      : null;
    const range: ActiveTurnRenderRange = {
      ...selected,
      targetTurnId,
      mode: 'history-window',
    };
    this.touchSessionHistoryTurnRange(
      sessionId,
      loadedRange,
      selected.startOrdinal,
      selected.endOrdinalExclusive,
    );
    view.activeRange = range;
    this.pruneSessionLoadedTurnRanges(sessionId, view);
    return { range: { ...range }, turns: [...turns] };
  }

  public activateSessionHistoryWindowFromTail(
    sessionId: string,
    targetOrdinal: number,
  ): SessionHistoryPresentation | null {
    const session = this.state.sessions.get(sessionId);
    const view = this.sessionHistoryViews.get(sessionId);
    if (
      this.state.activeSessionId !== sessionId
      || !session
      || !view
      || view.activeRange !== null
    ) {
      return null;
    }

    const totalTurnCount = projectedSessionTurnCount(session);
    const normalizedTargetOrdinal = Math.max(0, Math.floor(targetOrdinal));
    const tailOrdinal = totalTurnCount - 1;
    const loadedRange = view.loadedRanges.find(range =>
      range.startOrdinal <= normalizedTargetOrdinal
      && range.endOrdinalExclusive > normalizedTargetOrdinal
      && range.startOrdinal <= tailOrdinal
      && range.endOrdinalExclusive > tailOrdinal
    );
    if (!loadedRange) {
      return null;
    }

    const endOrdinalExclusive = Math.min(totalTurnCount, loadedRange.endOrdinalExclusive);
    const startOrdinal = Math.max(
      loadedRange.startOrdinal,
      endOrdinalExclusive - SESSION_HISTORY_PRESENTATION_HARD_TURN_BUDGET,
    );
    if (normalizedTargetOrdinal < startOrdinal) {
      return null;
    }
    const turns = sliceLoadedTurnRange(loadedRange, startOrdinal, endOrdinalExclusive);
    if (!turns) {
      return null;
    }

    const range: ActiveTurnRenderRange = {
      startOrdinal,
      endOrdinalExclusive,
      targetTurnId: null,
      mode: 'history-window',
    };
    this.touchSessionHistoryTurnRange(
      sessionId,
      loadedRange,
      startOrdinal,
      endOrdinalExclusive,
    );
    view.activeRange = range;
    this.pruneSessionLoadedTurnRanges(sessionId, view);
    return { range: { ...range }, turns: [...turns] };
  }

  public restoreSessionTailPresentation(sessionId: string): void {
    const view = this.sessionHistoryViews.get(sessionId);
    if (!view) {
      return;
    }
    view.navigationGeneration += 1;
    view.pendingTargetOrdinal = null;
    view.activeRange = null;
    this.pruneSessionLoadedTurnRanges(sessionId, view);
  }

  private ensureSessionHistoryView(
    sessionId: string,
    catalog?: SessionTurnCatalog | null,
  ): SessionHistoryViewState {
    const existing = this.sessionHistoryViews.get(sessionId);
    if (existing) {
      if (catalog !== undefined && existing.catalog === null) {
        if (catalog && existing.loadedRanges.length > 0) {
          // First catalog adoption versions previously unlocated live bodies.
          // Their local offsets cannot vouch for global history ordinals.
          existing.navigationGeneration += 1;
          existing.pendingTargetOrdinal = null;
          existing.activeRange = null;
          existing.loadedRanges = [];
          this.sessionHistoryTurnAccessTimes.delete(sessionId);
        }
        existing.catalog = catalog;
      }
      return existing;
    }

    const created: SessionHistoryViewState = {
      catalog: catalog ?? null,
      loadedRanges: [],
      activeRange: null,
      pendingTargetOrdinal: null,
      navigationGeneration: 0,
    };
    this.sessionHistoryViews.set(sessionId, created);
    return created;
  }

  private nextSessionHistoryAccessTime(candidate: number = Date.now()): number {
    this.sessionHistoryAccessClock = Math.max(
      this.sessionHistoryAccessClock + 1,
      candidate,
    );
    return this.sessionHistoryAccessClock;
  }

  private getSessionHistoryTurnAccessTimes(sessionId: string): Map<number, number> {
    const existing = this.sessionHistoryTurnAccessTimes.get(sessionId);
    if (existing) {
      return existing;
    }
    const created = new Map<number, number>();
    this.sessionHistoryTurnAccessTimes.set(sessionId, created);
    return created;
  }

  private touchSessionHistoryTurnRange(
    sessionId: string,
    range: LoadedTurnRange,
    startOrdinal: number,
    endOrdinalExclusive: number,
    accessedAt: number = this.nextSessionHistoryAccessTime(),
  ): void {
    const boundedStartOrdinal = Math.max(range.startOrdinal, startOrdinal);
    const boundedEndOrdinalExclusive = Math.min(
      range.endOrdinalExclusive,
      endOrdinalExclusive,
    );
    if (boundedEndOrdinalExclusive <= boundedStartOrdinal) {
      return;
    }

    const accessTimes = this.getSessionHistoryTurnAccessTimes(sessionId);
    for (
      let ordinal = boundedStartOrdinal;
      ordinal < boundedEndOrdinalExclusive;
      ordinal += 1
    ) {
      accessTimes.set(ordinal, accessedAt);
    }
    range.lastAccessedAt = Math.max(range.lastAccessedAt, accessedAt);
  }

  private getSessionHistoryTailProtectedIntervals(
    sessionId: string,
    _view?: SessionHistoryViewState,
  ): OrdinalInterval[] {
    const session = this.state.sessions.get(sessionId);
    if (!session || session.dialogTurns.length === 0) {
      return [];
    }
    const canonicalTailTurns = session.dialogTurns.filter(
      turn => !isProvisionalUsageReportTurn(turn),
    );
    if (canonicalTailTurns.length === 0) {
      return [];
    }

    const totalTurnCount = projectedSessionTurnCount(session);
    if (totalTurnCount <= 0) {
      return [];
    }

    return [{
      startOrdinal: Math.max(0, totalTurnCount - canonicalTailTurns.length),
      endOrdinalExclusive: totalTurnCount,
    }];
  }

  private getSessionHistoryProtectedIntervals(
    sessionId: string,
    view: SessionHistoryViewState,
    tailIntervals: readonly OrdinalInterval[],
  ): OrdinalInterval[] {
    const intervals: OrdinalInterval[] = [...tailIntervals];
    if (view.activeRange) {
      intervals.push({
        startOrdinal: view.activeRange.startOrdinal,
        endOrdinalExclusive: view.activeRange.endOrdinalExclusive,
      });
    }
    const pendingTargetOrdinal = view.pendingTargetOrdinal;
    if (pendingTargetOrdinal !== null) {
      const pendingRange = view.loadedRanges.find(range =>
        range.startOrdinal <= pendingTargetOrdinal
        && range.endOrdinalExclusive > pendingTargetOrdinal
      );
      if (pendingRange) {
        intervals.push(selectTargetHistoryPresentationRange(
          pendingRange,
          pendingTargetOrdinal,
        ));
      } else {
        intervals.push({
          startOrdinal: pendingTargetOrdinal,
          endOrdinalExclusive: pendingTargetOrdinal + 1,
        });
      }
    }
    for (const protection of this.sessionTurnWindowProtections.values()) {
      if (!this.ownedByActiveSurface(protection) || protection.sessionId !== sessionId) {
        continue;
      }
      intervals.push({
        startOrdinal: protection.startOrdinal,
        endOrdinalExclusive: protection.endOrdinalExclusive,
      });
    }
    return mergeOrdinalIntervals(intervals);
  }

  private pruneSessionLoadedTurnRanges(
    sessionId: string,
    view: SessionHistoryViewState = this.ensureSessionHistoryView(sessionId),
  ): void {
    // The canonical tail is retained outside the ordinary cache budget. When
    // non-tail data crosses the hard limit, LRU entries are sliced back toward
    // the soft limit without touching active or pending navigation intervals.
    const tailIntervals = mergeOrdinalIntervals(
      this.getSessionHistoryTailProtectedIntervals(sessionId, view),
    );
    const nonTailSegments = view.loadedRanges.flatMap(range =>
      subtractOrdinalIntervals(range, tailIntervals).map(interval => ({
        ...interval,
        range,
      }))
    );
    const nonTailTurnCount = nonTailSegments.reduce(
      (count, segment) => count + segment.endOrdinalExclusive - segment.startOrdinal,
      0,
    );
    if (
      nonTailTurnCount
      <= SESSION_HISTORY_LOADED_RANGE_CACHE_HARD_TURN_BUDGET
    ) {
      return;
    }
    const nonTailOrdinals = nonTailSegments.flatMap(segment =>
      Array.from(
        { length: segment.endOrdinalExclusive - segment.startOrdinal },
        (_, index) => ({
          ordinal: segment.startOrdinal + index,
          range: segment.range,
        }),
      )
    );

    const protectedIntervals = this.getSessionHistoryProtectedIntervals(
      sessionId,
      view,
      tailIntervals,
    );
    const protectedNonTailCount = nonTailOrdinals.reduce(
      (count, entry) => count + Number(
        ordinalIsInIntervals(entry.ordinal, protectedIntervals),
      ),
      0,
    );
    const retainedNonTailTarget = Math.max(
      SESSION_HISTORY_LOADED_RANGE_CACHE_SOFT_TURN_BUDGET,
      protectedNonTailCount,
    );
    const evictionCount = Math.max(
      0,
      nonTailOrdinals.length - retainedNonTailTarget,
    );
    if (evictionCount === 0) {
      return;
    }

    const accessTimes = this.getSessionHistoryTurnAccessTimes(sessionId);
    const candidates = nonTailOrdinals
      .filter(entry => !ordinalIsInIntervals(entry.ordinal, protectedIntervals))
      .sort((left, right) => {
        const leftAccessedAt = accessTimes.get(left.ordinal) ?? left.range.lastAccessedAt;
        const rightAccessedAt = accessTimes.get(right.ordinal) ?? right.range.lastAccessedAt;
        return leftAccessedAt - rightAccessedAt
          || ordinalDistanceFromIntervals(right.ordinal, protectedIntervals)
            - ordinalDistanceFromIntervals(left.ordinal, protectedIntervals)
          || left.ordinal - right.ordinal;
      });
    const evictedOrdinals = new Set(
      candidates.slice(0, evictionCount).map(entry => entry.ordinal),
    );
    if (evictedOrdinals.size === 0) {
      return;
    }

    const retainedRanges: LoadedTurnRange[] = [];
    const retainedOrdinals = new Set<number>();
    for (const range of view.loadedRanges) {
      let segmentStartOrdinal: number | null = null;
      for (
        let ordinal = range.startOrdinal;
        ordinal <= range.endOrdinalExclusive;
        ordinal += 1
      ) {
        const retained = ordinal < range.endOrdinalExclusive
          && !evictedOrdinals.has(ordinal);
        if (retained && segmentStartOrdinal === null) {
          segmentStartOrdinal = ordinal;
          continue;
        }
        if (retained || segmentStartOrdinal === null) {
          continue;
        }

        const segmentTurns = range.turns.slice(
          segmentStartOrdinal - range.startOrdinal,
          ordinal - range.startOrdinal,
        );
        if (segmentTurns.length > 0) {
          let lastAccessedAt = range.lastAccessedAt;
          for (
            let retainedOrdinal = segmentStartOrdinal;
            retainedOrdinal < ordinal;
            retainedOrdinal += 1
          ) {
            retainedOrdinals.add(retainedOrdinal);
            lastAccessedAt = Math.max(
              lastAccessedAt,
              accessTimes.get(retainedOrdinal) ?? range.lastAccessedAt,
            );
          }
          retainedRanges.push({
            startOrdinal: segmentStartOrdinal,
            endOrdinalExclusive: ordinal,
            turns: segmentTurns,
            lastAccessedAt,
            source: range.source,
          });
        }
        segmentStartOrdinal = null;
      }
    }

    for (const ordinal of accessTimes.keys()) {
      if (!retainedOrdinals.has(ordinal)) {
        accessTimes.delete(ordinal);
      }
    }
    if (accessTimes.size === 0) {
      this.sessionHistoryTurnAccessTimes.delete(sessionId);
    }
    view.loadedRanges = retainedRanges;
  }

  private cacheSessionLoadedTurnRange(
    sessionId: string,
    range: LoadedTurnRange,
    catalog?: SessionTurnCatalog | null,
    preferredOrdinal: number = range.startOrdinal,
  ): LoadedTurnRange {
    const view = this.ensureSessionHistoryView(sessionId, catalog);
    const accessedAt = this.nextSessionHistoryAccessTime(range.lastAccessedAt);
    const incomingRange = { ...range, lastAccessedAt: accessedAt };
    view.loadedRanges = mergeLoadedTurnRanges(view.loadedRanges, incomingRange);
    const mergedRange = view.loadedRanges.find(candidate =>
      candidate.startOrdinal <= incomingRange.startOrdinal
      && candidate.endOrdinalExclusive >= incomingRange.endOrdinalExclusive
    );
    if (mergedRange) {
      this.touchSessionHistoryTurnRange(
        sessionId,
        mergedRange,
        incomingRange.startOrdinal,
        incomingRange.endOrdinalExclusive,
        accessedAt,
      );
    }
    this.pruneSessionLoadedTurnRanges(sessionId, view);
    this.scheduleHistoryBudget();
    return view.loadedRanges.find(candidate =>
      candidate.startOrdinal <= preferredOrdinal
      && candidate.endOrdinalExclusive > preferredOrdinal
    ) ?? incomingRange;
  }

  private seedSessionHistoryLoadedRanges(
    sessionId: string,
    source: LoadedTurnRangeSource = 'initial-tail',
  ): void {
    const session = this.state.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const catalog = session.turnCatalog?.sessionId === sessionId
      ? session.turnCatalog
      : undefined;
    const existingView = this.sessionHistoryViews.get(sessionId);
    if (
      catalog
      && existingView?.catalog
      && existingView.catalog.revision !== catalog.revision
    ) {
      existingView.navigationGeneration += 1;
      existingView.pendingTargetOrdinal = null;
      existingView.activeRange = null;
      existingView.loadedRanges = [];
      this.sessionHistoryTurnAccessTimes.delete(sessionId);
    }
    const view = this.ensureSessionHistoryView(sessionId, catalog ?? null);
    if (catalog) {
      view.catalog = catalog;
    }
    const canonicalTailTurns = session.dialogTurns.filter(
      turn => !isProvisionalUsageReportTurn(turn),
    );
    if (canonicalTailTurns.length === 0) {
      return;
    }

    const entryByTurnId = new Map(
      (catalog?.entries ?? [])
        .filter(entry => typeof entry.turnId === 'string')
        .map(entry => [entry.turnId as string, entry]),
    );
    const entryByStorageIndex = new Map(
      (catalog?.entries ?? []).map(entry => [entry.storageTurnIndex, entry]),
    );
    const located = canonicalTailTurns
      .map(turn => {
        const storageTurnIndex = resolveStorageTurnIndex(session, turn);
        const entry = entryByTurnId.get(turn.id)
          ?? (storageTurnIndex !== undefined
            ? entryByStorageIndex.get(storageTurnIndex)
            : undefined);
        return entry ? { ordinal: entry.ordinal, turn } : null;
      })
      .filter((value): value is { ordinal: number; turn: DialogTurn } => value !== null)
      .sort((left, right) => left.ordinal - right.ordinal);
    const uniqueLocated = located.filter(
      (value, index) => index === 0 || located[index - 1].ordinal !== value.ordinal,
    );
    const now = Date.now();

    if (uniqueLocated.length === canonicalTailTurns.length) {
      let groupStart = 0;
      for (let index = 1; index <= uniqueLocated.length; index += 1) {
        const continues = index < uniqueLocated.length
          && uniqueLocated[index].ordinal === uniqueLocated[index - 1].ordinal + 1;
        if (continues) {
          continue;
        }
        const group = uniqueLocated.slice(groupStart, index);
        this.cacheSessionLoadedTurnRange(sessionId, {
          startOrdinal: group[0].ordinal,
          endOrdinalExclusive: group[group.length - 1].ordinal + 1,
          turns: group.map(value => value.turn),
          lastAccessedAt: now,
          source,
        }, catalog ?? null);
        groupStart = index;
      }
      return;
    }

    const totalTurnCount = projectedSessionTurnCount(session);
    const startOrdinal = Math.max(0, totalTurnCount - canonicalTailTurns.length);
    this.cacheSessionLoadedTurnRange(sessionId, {
      startOrdinal,
      endOrdinalExclusive: startOrdinal + canonicalTailTurns.length,
      turns: [...canonicalTailTurns],
      lastAccessedAt: now,
      source,
    }, catalog ?? null);
  }

  private updateAuthoritativeSessionTurnCatalog(
    sessionId: string,
    catalog: SessionTurnCatalog,
  ): void {
    if (catalog.sessionId !== sessionId) {
      return;
    }
    const view = this.ensureSessionHistoryView(sessionId, catalog);
    if (view.catalog?.revision !== catalog.revision) {
      // Catalog revisions also version the cached bodies and in-flight reads.
      // A stale page can discover a rewrite before the next Session snapshot.
      view.navigationGeneration += 1;
      view.pendingTargetOrdinal = null;
      view.activeRange = null;
      view.loadedRanges = [];
      this.sessionHistoryTurnAccessTimes.delete(sessionId);
    }
    view.catalog = catalog;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        turnCatalog: catalog,
        totalTurnCount: catalog.totalTurnCount,
      });
      return { ...prev, sessions: newSessions };
    });
  }

  private isSessionTurnNavigationCurrent(
    sessionId: string,
    generation: number,
    targetOrdinal: number,
  ): boolean {
    const view = this.sessionHistoryViews.get(sessionId);
    return this.state.activeSessionId === sessionId
      && view?.navigationGeneration === generation
      && view.pendingTargetOrdinal === targetOrdinal;
  }

  private isSessionTurnWindowRequestCurrent(
    sessionId: string,
    generation: number,
    targetOrdinal: number,
    source: 'target' | 'prefetch',
  ): boolean {
    if (source === 'target') {
      return this.isSessionTurnNavigationCurrent(sessionId, generation, targetOrdinal);
    }

    const view = this.sessionHistoryViews.get(sessionId);
    return this.state.activeSessionId === sessionId
      && view?.navigationGeneration === generation
      && (view.activeRange === null || view.activeRange.mode === 'history-window');
  }

  private invalidateSessionTurnNavigationIntents(): void {
    for (const [sessionId, view] of this.sessionHistoryViews) {
      if (view.pendingTargetOrdinal === null) {
        continue;
      }
      view.navigationGeneration += 1;
      view.pendingTargetOrdinal = null;
      this.pruneSessionLoadedTurnRanges(sessionId, view);
    }
  }

  /**
   * Workspace identity every persisted-history read is addressed with.
   *
   * The ID is a storage selector, not the execution directory: the backend
   * resolves the session directory through the workspace record it is given, and
   * an isolated worktree record resolves to the same directory as the project it
   * belongs to. A worktree record is created on demand and can be absent from the
   * open workspace set, which the backend rejects outright, so history is always
   * read through the owning project the navigation list groups the session under.
   */
  private sessionHistoryWorkspaceId(sessionId: string): string {
    const session = this.state.sessions.get(sessionId);
    const workspaceId = session
      ? sessionOwningWorkspaceId(session)
      : undefined;
    if (!workspaceId) throw new Error(`Workspace ID is unavailable for session: ${sessionId}`);
    return workspaceId;
  }

  private workspaceForId(workspaceId: string) {
    const catalog = workspaceManager.getState();
    const workspace = catalog.openedWorkspaces.get(workspaceId)
      ?? catalog.recentWorkspaces.find(record => record.id === workspaceId)
      ?? catalog.assistantWorkspaces?.find(record => record.id === workspaceId);
    if (!workspace) throw new Error(`Workspace ID is unavailable: ${workspaceId}`);
    return {
      workspacePath: workspace.rootPath,
      remoteConnectionId: workspace.workspaceKind === 'remote' ? workspace.connectionId : undefined,
      remoteSshHost: workspace.workspaceKind === 'remote' ? workspace.sshHost : undefined,
    };
  }

  private getMetadataListRequestKey(workspaceId: string): string {
    return this.surfaceKey(workspaceId);
  }

  private getMetadataPageRequestKey(workspaceId: string, limit: number, cursor?: string): string {
    return this.surfaceKey(workspaceId, cursor || '', limit);
  }

  private getFullHistoryHydrationKey(
    sessionId: string,
    workspaceId: string,
    includeInternal?: boolean,
  ): string {
    return this.surfaceKey(sessionId, workspaceId, includeInternal === true ? 1 : 0);
  }

  private scheduleCompleteSessionHistoryLoad(
    request: CompleteSessionHistoryLoadRequest,
  ): FullHistoryHydrationRequest {
    const requestKey = this.getFullHistoryHydrationKey(
      request.sessionId,
      request.workspaceId,
      request.includeInternal,
    );
    const existingRequest = this.fullHistoryHydrationRequests.get(requestKey);
    if (existingRequest) {
      if (request.startImmediately === true) {
        existingRequest.startNow?.();
      }
      return existingRequest;
    }

    const remote = isRemoteTraceContext(request.remoteConnectionId, request.remoteSshHost);
    const requireActiveSession = request.requireActiveSession === true;
    startupTrace.markPhase('historical_session_full_hydrate_scheduled', {
      remote,
      sessionId: request.sessionId,
      sessionTraceId: request.initialSessionTraceId,
      loadedTurnCount: request.expectedDialogTurnIds.length,
      requireActiveSession,
      scheduler: remote ? 'idle' : 'after_initial_paint_idle',
    });

    let cancelScheduled: (() => void) | undefined;
    let releaseAfterInitialPaint: ((options?: FullHistoryHydrationReleaseOptions) => void) | undefined;
    let resolveRequest: (() => void) | undefined;
    let started = false;
    let startFullHydrate: (
      trigger: 'idle' | 'initial_paint' | 'timeout' | 'explicit',
    ) => void = () => undefined;
    const promise = new Promise<void>(resolve => {
      resolveRequest = resolve;
      startFullHydrate = (trigger: 'idle' | 'initial_paint' | 'timeout' | 'explicit') => {
        if (started) {
          return;
        }
        started = true;
        startupTrace.markPhase('historical_session_full_hydrate_released', {
          remote,
          sessionId: request.sessionId,
          sessionTraceId: request.initialSessionTraceId,
          trigger,
        });
        void this.completeSessionHistoryLoad(request)
          .catch(error => {
            startupTrace.markPhase('historical_session_full_hydrate_failed', {
              remote,
              sessionId: request.sessionId,
              sessionTraceId: `${request.initialSessionTraceId}-full`,
            });
            if (isSurfaceChangedError(error)) {
              return;
            }
            log.warn('Failed to complete partial session history restore', {
              sessionId: request.sessionId,
              error,
            });
          })
          .finally(resolve);
      };

      if (request.startImmediately === true) {
        startFullHydrate('explicit');
        return;
      }

      if (remote) {
        cancelScheduled = scheduleHistoricalSessionFullHydrate(() => startFullHydrate('idle'));
        return;
      }

      const scheduled = scheduleLocalHistoricalSessionFullHydrate(startFullHydrate);
      cancelScheduled = scheduled.cancel;
      releaseAfterInitialPaint = scheduled.releaseAfterInitialPaint;
    }).finally(() => {
      const currentRequest = this.fullHistoryHydrationRequests.get(requestKey);
      if (currentRequest?.promise === promise) {
        this.fullHistoryHydrationRequests.delete(requestKey);
      }
    });

    const hydrationRequest: FullHistoryHydrationRequest = {
      surfaceId: getActiveSurfaceId(),
      sessionId: request.sessionId,
      remote,
      requireActiveSession,
      sessionTraceId: request.initialSessionTraceId,
      promise,
      cancel: () => {
        cancelScheduled?.();
        resolveRequest?.();
      },
      startNow: () => {
        cancelScheduled?.();
        startFullHydrate('explicit');
      },
    };

    if (releaseAfterInitialPaint) {
      hydrationRequest.releaseAfterInitialPaint = (options?: FullHistoryHydrationReleaseOptions) => {
        releaseAfterInitialPaint?.(options);
      };
    }

    this.fullHistoryHydrationRequests.set(requestKey, hydrationRequest);
    return hydrationRequest;
  }

  private cancelLocalSessionHistoryCompletion(sessionId: string, reason: string): boolean {
    let cancelled = false;
    for (const [requestKey, request] of this.fullHistoryHydrationRequests) {
      if (
        !this.ownedByActiveSurface(request)
        || request.sessionId !== sessionId
        || request.remote
        || !request.requireActiveSession
      ) {
        continue;
      }
      request.cancel?.();
      this.fullHistoryHydrationRequests.delete(requestKey);
      startupTrace.markPhase('historical_session_full_hydrate_cancelled', {
        remote: false,
        sessionId,
        sessionTraceId: request.sessionTraceId,
        reason,
      });
      cancelled = true;
    }
    return cancelled;
  }

  private clearRemovedSessionHistoryState(sessionIds: Iterable<string>, reason: string): void {
    const removedSessionIds = new Set(sessionIds);
    for (const id of removedSessionIds) {
      this.activeSurface.relaySessionHistory.get(id)?.close();
      this.activeSurface.relaySessionHistory.delete(id);
      this.activeSurface.relaySessionRecords.delete(id);
      this.activeSurface.relayPendingRecordTurns.delete(id);
      this.activeSurface.relayResyncingSessions.delete(id);
      this.activeSurface.relayQuestionMailboxes.delete(id);
      this.activeSurface.relayRecordVersions.delete(id);
      this.activeSurface.relayMailboxVersions.delete(id);
    }
    if (removedSessionIds.size === 0) {
      return;
    }

    for (const [requestKey, request] of this.fullHistoryHydrationRequests) {
      if (!this.ownedByActiveSurface(request) || !removedSessionIds.has(request.sessionId)) {
        continue;
      }

      request.cancel?.();
      this.fullHistoryHydrationRequests.delete(requestKey);
      startupTrace.markPhase('historical_session_full_hydrate_cancelled', {
        remote: request.remote,
        sessionId: request.sessionId,
        sessionTraceId: request.sessionTraceId,
        reason,
      });
    }

    for (const sessionId of removedSessionIds) {
      this.deferredFullHistoryProjections.delete(sessionId);
      this.fullHistoryProjectionApplyRequests.delete(sessionId);
      this.sessionHistoryViews.delete(sessionId);
      this.sessionHistoryTurnAccessTimes.delete(sessionId);
      this.userQuestionSnapshotRevisions.delete(sessionId);
      const key = this.surfaceKey(sessionId);
      this.persistedHistoryTurnIds.delete(key);
      const resident = this.historyResidency.get(key);
      if (resident) {
        resourceBudget.delete(resident.key);
        this.historyResidency.delete(key);
      }
      useCheckpointStore.getState().resetSession(sessionId);
    }

    const activeSurfaceId = getActiveSurfaceId();
    for (const requestKey of this.sessionTurnWindowRequests.keys()) {
      try {
        const [surfaceId, sessionId] = JSON.parse(requestKey) as [DeviceSurfaceId, string];
        if (surfaceId === activeSurfaceId && removedSessionIds.has(sessionId)) {
          this.sessionTurnWindowRequests.delete(requestKey);
        }
      } catch {
        // Ignore malformed internal keys; they expire when their request settles.
      }
    }
    for (const [requestKey, protection] of this.sessionTurnWindowProtections) {
      if (this.ownedByActiveSurface(protection) && removedSessionIds.has(protection.sessionId)) {
        this.sessionTurnWindowProtections.delete(requestKey);
      }
    }
  }

  private scheduleActiveLegacyPartialSessionHistoryCompletion(
    sessionId: string,
    reason: string
  ): boolean {
    const session = this.state.sessions.get(sessionId);
    if (
      this.state.activeSessionId !== sessionId ||
      !session ||
      session.historyState !== 'ready' ||
      session.isPartial !== true ||
      session.turnCatalog?.sessionId === sessionId ||
      isRemoteTraceContext(session.remoteConnectionId, session.remoteSshHost) ||
      this.hasPendingSessionHistoryCompletion(sessionId) ||
      this.hasDeferredSessionHistoryProjection(sessionId)
    ) {
      return false;
    }

    const canonicalTurns = canonicalSessionTurns(session);
    const workspaceId = sessionOwningWorkspaceId(session);
    if (!workspaceId || canonicalTurns.length === 0) {
      return false;
    }

    const sessionTraceId = `${sessionId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
    startupTrace.markPhase('historical_session_full_hydrate_rescheduled', {
      remote: false,
      sessionId,
      sessionTraceId,
      reason,
      loadedTurnCount: canonicalTurns.length,
      totalTurnCount: session.totalTurnCount,
    });
    this.scheduleCompleteSessionHistoryLoad({
      sessionId,
      workspaceId,
      initialSessionTraceId: sessionTraceId,
      requireActiveSession: true,
      expectedDialogTurnIds: canonicalTurns.map(turn => turn.id),
    });
    return true;
  }

  public hasPendingSessionHistoryCompletion(sessionId: string): boolean {
    for (const request of this.fullHistoryHydrationRequests.values()) {
      if (this.ownedByActiveSurface(request) && request.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  public hasDeferredSessionHistoryProjection(sessionId: string): boolean {
    return this.deferredFullHistoryProjections.has(sessionId);
  }

  public async ensureSessionFullHistory(sessionId: string, reason: string): Promise<boolean> {
    if (getActiveSurfaceId() !== 'local') {
      const scope = getActiveSurfaceScope();
      const surface = this.activeSurface;
      await this.loadRelaySessionHistory(sessionId);
      scope.assertCurrent('complete relay session history');
      const history = surface.relaySessionHistory.get(sessionId);
      while (surface.state.sessions.get(sessionId)?.isPartial) {
        if (!history || !await history.loadOlder()) break;
        scope.assertCurrent('continue relay session history');
      }
      scope.assertCurrent('finish relay session history');
      return surface.state.sessions.get(sessionId)?.isPartial === false;
    }
    const session = this.state.sessions.get(sessionId);
    if (!session || session.historyState !== 'ready') {
      return false;
    }
    if (session.isPartial !== true) {
      return true;
    }

    this.fullHistoryProjectionApplyRequests.add(sessionId);
    const applied = this.applyDeferredSessionHistoryProjection(sessionId, reason);
    if (applied) {
      return true;
    }

    let hydrationRequest = Array.from(this.fullHistoryHydrationRequests.values()).find(
      request => this.ownedByActiveSurface(request) && request.sessionId === sessionId,
    );
    if (!hydrationRequest) {
      const canonicalTurns = canonicalSessionTurns(session);
      const workspaceId = sessionOwningWorkspaceId(session);
      if (!workspaceId || canonicalTurns.length === 0) {
        this.fullHistoryProjectionApplyRequests.delete(sessionId);
        return false;
      }

      const sessionTraceId = `${sessionId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
      hydrationRequest = this.scheduleCompleteSessionHistoryLoad({
        sessionId,
        workspaceId,
        remoteConnectionId: session.remoteConnectionId,
        remoteSshHost: session.remoteSshHost,
        includeInternal: shouldIncludeInternalSession(session),
        requireActiveSession: false,
        startImmediately: true,
        initialSessionTraceId: sessionTraceId,
        expectedDialogTurnIds: canonicalTurns.map(turn => turn.id),
      });
    } else {
      hydrationRequest.startNow?.();
    }

    startupTrace.markPhase('historical_session_full_history_ensure_requested', {
      sessionId,
      reason,
      remote: hydrationRequest.remote,
      loadedTurnCount: canonicalSessionTurns(session).length,
      totalTurnCount: session.totalTurnCount,
    });
    await hydrationRequest.promise;

    const appliedAfterLoad = this.applyDeferredSessionHistoryProjection(sessionId, reason);
    const ready = this.state.sessions.get(sessionId)?.isPartial !== true;
    if (!ready) {
      this.fullHistoryProjectionApplyRequests.delete(sessionId);
    }
    startupTrace.markPhase('historical_session_full_history_ensure_finished', {
      sessionId,
      reason,
      remote: hydrationRequest.remote,
      ready,
      applied: appliedAfterLoad,
    });
    return ready;
  }

  private requestTurnWindowCompatibilityFallback(sessionId: string): boolean {
    const session = this.state.sessions.get(sessionId);
    if (!session || session.historyState !== 'ready' || session.isPartial !== true) {
      return false;
    }
    void this.ensureSessionFullHistory(sessionId, 'turn-window-unsupported');
    return true;
  }

  private retainSessionTurnWindowProtection(
    key: string,
    protection: Omit<SessionTurnWindowProtection, 'retainCount' | 'surfaceId'>,
  ): () => void {
    const existing = this.sessionTurnWindowProtections.get(key);
    if (existing) {
      existing.retainCount += 1;
    } else {
      this.sessionTurnWindowProtections.set(key, {
        ...protection,
        surfaceId: getActiveSurfaceId(),
        retainCount: 1,
      });
    }

    return () => {
      const current = this.sessionTurnWindowProtections.get(key);
      if (!current) {
        return;
      }
      current.retainCount -= 1;
      if (current.retainCount <= 0) {
        this.sessionTurnWindowProtections.delete(key);
      }
    };
  }

  private async invokeSessionTurnWindowRequest(
    key: string,
    request: Parameters<typeof agentAPI.loadSessionTurnWindow>[0],
  ): Promise<LoadSessionTurnWindowResponse> {
    const existing = this.sessionTurnWindowRequests.get(key);
    if (existing) {
      return existing;
    }

    const promise = agentAPI.loadSessionTurnWindow(request);
    this.sessionTurnWindowRequests.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.sessionTurnWindowRequests.get(key) === promise) {
        this.sessionTurnWindowRequests.delete(key);
      }
    }
  }

  public loadPreviousSessionTurnWindow(
    sessionId: string,
    targetOrdinal: number,
  ): Promise<SessionTurnWindowLoadResult> {
    // The tail warm-up and the older boundary must share the same request.
    return this.loadSessionTurnWindow(sessionId, targetOrdinal, {
      source: 'prefetch',
      before: 12,
      after: 1,
    });
  }

  public async loadSessionTurnWindow(
    sessionId: string,
    targetOrdinal: number,
    options?: LoadSessionTurnWindowOptions,
  ): Promise<SessionTurnWindowLoadResult> {
    if (getActiveSurfaceId() !== 'local') {
      await this.ensureSessionFullHistory(sessionId, 'relay-turn-navigation');
    }
    const session = this.state.sessions.get(sessionId);
    const catalog = session?.turnCatalog?.sessionId === sessionId
      ? session.turnCatalog
      : this.sessionHistoryViews.get(sessionId)?.catalog ?? undefined;
    const normalizedTargetOrdinal = Math.max(0, Math.floor(targetOrdinal));
    const view = this.ensureSessionHistoryView(sessionId, catalog ?? null);
    const source = options?.source ?? 'target';
    if (source === 'target' && view.pendingTargetOrdinal !== normalizedTargetOrdinal) {
      view.navigationGeneration += 1;
      view.pendingTargetOrdinal = normalizedTargetOrdinal;
    }
    const generation = view.navigationGeneration;
    const entry = catalog?.entries.find(
      candidate => candidate.ordinal === normalizedTargetOrdinal,
    );
    const notFound = (): SessionTurnWindowLoadResult => ({
      status: 'not-found',
      sessionId,
      targetOrdinal: normalizedTargetOrdinal,
      navigationGeneration: generation,
      isCurrent: this.isSessionTurnWindowRequestCurrent(
        sessionId,
        generation,
        normalizedTargetOrdinal,
        source,
      ),
      cacheHit: false,
      ...(catalog ? { catalog } : {}),
    });
    if (!session || !catalog) return notFound();

    const cachedRange = view.loadedRanges.find(range =>
      range.startOrdinal <= normalizedTargetOrdinal
      && range.endOrdinalExclusive > normalizedTargetOrdinal
    );
    if (cachedRange) {
      const cachedTarget = cachedRange.turns[normalizedTargetOrdinal - cachedRange.startOrdinal];
      // A live/optimistic Turn can be rendered before the next persisted
      // catalog includes it. Only the current canonical tail can vouch for
      // that ordinal; an unrelated stale cache entry cannot fill a catalog gap.
      const canonicalTarget = !entry && cachedTarget
        ? session.dialogTurns.find(turn => turn.id === cachedTarget.id)
        : undefined;
      const canonicalOrdinal = canonicalTarget
        ? resolveDialogTurnIdentity(session, canonicalTarget)?.ordinal
        : undefined;
      const cachedStorageTurnIndex = cachedTarget
        ? resolveStorageTurnIndex(session, cachedTarget)
        : undefined;
      if (cachedTarget && (entry
        ? (!entry.turnId || cachedTarget.id === entry.turnId)
          && (cachedStorageTurnIndex === undefined || cachedStorageTurnIndex === entry.storageTurnIndex)
        : canonicalOrdinal === normalizedTargetOrdinal)) {
        const selected = selectTargetHistoryPresentationRange(
          cachedRange,
          normalizedTargetOrdinal,
        );
        this.touchSessionHistoryTurnRange(
          sessionId,
          cachedRange,
          selected.startOrdinal,
          selected.endOrdinalExclusive,
        );
        return {
          status: 'ready',
          sessionId,
          targetOrdinal: normalizedTargetOrdinal,
          targetTurnId: cachedTarget?.id,
          navigationGeneration: generation,
          isCurrent: this.isSessionTurnWindowRequestCurrent(
            sessionId,
            generation,
            normalizedTargetOrdinal,
            source,
          ),
          cacheHit: true,
          range: cachedRange,
          catalog,
        };
      }
    }

    if (!entry) return notFound();

    if (getActiveSurfaceId() !== 'local') {
      // Turn navigation reads the same canonical log replica. It never starts
      // a second transcript restore/RPC path after a cache eviction.
      const before = Math.max(0, Math.floor(options?.before ?? SESSION_TURN_WINDOW_DEFAULT_BEFORE));
      const after = Math.max(1, Math.floor(options?.after ?? SESSION_TURN_WINDOW_DEFAULT_AFTER));
      const startOrdinal = Math.max(0, normalizedTargetOrdinal - before);
      const endOrdinalExclusive = Math.min(catalog.entries.length, normalizedTargetOrdinal + after);
      const byId = new Map(session.dialogTurns.map(turn => [turn.id, turn]));
      const turns = catalog.entries.slice(startOrdinal, endOrdinalExclusive)
        .map(entry => entry.turnId ? byId.get(entry.turnId) : undefined);
      if (turns.some(turn => !turn)) throw new Error('Relay turn catalog does not match its history');
      const range = this.cacheSessionLoadedTurnRange(sessionId, {
        startOrdinal, endOrdinalExclusive, turns: turns as DialogTurn[],
        lastAccessedAt: Date.now(), source: 'target',
      }, catalog, normalizedTargetOrdinal);
      return { status: 'ready', sessionId, targetOrdinal: normalizedTargetOrdinal,
        targetTurnId: entry.turnId, navigationGeneration: generation,
        isCurrent: this.isSessionTurnWindowRequestCurrent(sessionId, generation, normalizedTargetOrdinal, source),
        cacheHit: true, range, catalog };
    }

    // The owning workspace ID selects the session store; the project root and
    // SSH facts stay only as the upgrade projection for older hosts.
    const workspaceId = session.workspaceId ?? session.config.workspaceId;
    const workspacePath = sessionProjectWorkspacePath(session);
    if (!workspaceId && !workspacePath) {
      return {
        status: 'not-found',
        sessionId,
        targetOrdinal: normalizedTargetOrdinal,
        navigationGeneration: generation,
        isCurrent: this.isSessionTurnWindowRequestCurrent(
          sessionId,
          generation,
          normalizedTargetOrdinal,
          source,
        ),
        cacheHit: false,
        catalog,
      };
    }

    const before = Math.min(
      SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT,
      Math.max(0, Math.floor(options?.before ?? SESSION_TURN_WINDOW_DEFAULT_BEFORE)),
    );
    const after = Math.min(
      SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT,
      Math.max(1, Math.floor(options?.after ?? SESSION_TURN_WINDOW_DEFAULT_AFTER)),
    );
    return this.loadSessionTurnWindowAttempt({
      sessionId,
      workspaceId,
      workspacePath: workspacePath ?? '',
      remoteConnectionId: session.remoteConnectionId,
      remoteSshHost: session.remoteSshHost,
      includeInternal:
        options?.includeInternal
        ?? shouldIncludeInternalSession(session),
      targetOrdinal: normalizedTargetOrdinal,
      targetStorageTurnIndex: entry.storageTurnIndex,
      originalTargetTurnId: entry.turnId,
      catalog,
      before,
      after,
      source,
      generation,
      staleRetryCount: 0,
    });
  }

  private async loadSessionTurnWindowAttempt(request: {
    sessionId: string;
    workspaceId?: string;
    workspacePath: string;
    remoteConnectionId?: string;
    remoteSshHost?: string;
    includeInternal: boolean;
    targetOrdinal: number;
    targetStorageTurnIndex: number;
    originalTargetTurnId?: string;
    catalog: SessionTurnCatalog;
    before: number;
    after: number;
    source: 'target' | 'prefetch';
    generation: number;
    staleRetryCount: number;
  }): Promise<SessionTurnWindowLoadResult> {
    const scope = getActiveSurfaceScope();
    const supportKey = restoreCommandSupportKey(
      'load_session_turn_window',
      request.remoteConnectionId,
      request.remoteSshHost,
    );
    if (
      typeof agentAPI.loadSessionTurnWindow !== 'function'
      || this.unsupportedRestoreCommands.has(supportKey)
    ) {
      const fallbackRequested = this.requestTurnWindowCompatibilityFallback(request.sessionId);
      return {
        status: 'unsupported',
        sessionId: request.sessionId,
        targetOrdinal: request.targetOrdinal,
        targetTurnId: request.originalTargetTurnId,
        navigationGeneration: request.generation,
        isCurrent: this.isSessionTurnWindowRequestCurrent(
          request.sessionId,
          request.generation,
          request.targetOrdinal,
          request.source,
        ),
        cacheHit: false,
        catalog: request.catalog,
        fallbackRequested,
      };
    }

    const requestKey = this.surfaceKey(
      request.sessionId,
      request.workspaceId ?? '',
      request.workspaceId ? '' : request.workspacePath,
      request.workspaceId ? '' : request.remoteConnectionId ?? '',
      request.workspaceId ? '' : request.remoteSshHost ?? '',
      request.targetStorageTurnIndex,
      request.catalog.revision,
      request.originalTargetTurnId ?? '',
      request.includeInternal ? 'internal' : 'public',
      request.before,
      request.after,
    );
    const releaseWindowProtection = this.retainSessionTurnWindowProtection(
      requestKey,
      {
        sessionId: request.sessionId,
        startOrdinal: Math.max(0, request.targetOrdinal - request.before),
        endOrdinalExclusive: Math.min(
          request.catalog.totalTurnCount,
          request.targetOrdinal + request.after + 1,
        ),
      },
    );
    let response: LoadSessionTurnWindowResponse;
    try {
      response = await this.invokeSessionTurnWindowRequest(requestKey, {
        sessionId: request.sessionId,
        workspaceId: request.workspaceId,
        workspacePath: request.workspacePath,
        includeInternal: request.includeInternal,
        targetStorageTurnIndex: request.targetStorageTurnIndex,
        expectedTurnId: request.originalTargetTurnId,
        expectedCatalogRevision: request.catalog.revision,
        before: request.before,
        after: request.after,
        remoteConnectionId: request.remoteConnectionId,
        remoteSshHost: request.remoteSshHost,
      });
    } catch (error) {
      releaseWindowProtection();
      if (!isUnsupportedTauriCommandError(error, 'load_session_turn_window')) {
        throw error;
      }
      this.unsupportedRestoreCommands.add(supportKey);
      const fallbackRequested = this.requestTurnWindowCompatibilityFallback(request.sessionId);
      startupTrace.markPhase('historical_session_turn_window_fallback', {
        sessionId: request.sessionId,
        remote: isRemoteTraceContext(request.remoteConnectionId, request.remoteSshHost),
        reason: 'unsupported-command',
        fallbackRequested,
      });
      return {
        status: 'unsupported',
        sessionId: request.sessionId,
        targetOrdinal: request.targetOrdinal,
        targetTurnId: request.originalTargetTurnId,
        navigationGeneration: request.generation,
        isCurrent: this.isSessionTurnWindowRequestCurrent(
          request.sessionId,
          request.generation,
          request.targetOrdinal,
          request.source,
        ),
        cacheHit: false,
        catalog: request.catalog,
        fallbackRequested,
      };
    }

    try {
      // Windows are cached against the projection they were requested for.
      scope.assertCurrent('loadSessionTurnWindow');
      if (response.status === 'ready') {
        if (
          response.endOrdinalExclusive <= response.startOrdinal
          || response.turns.length !== response.endOrdinalExclusive - response.startOrdinal
        ) {
          throw new Error('Session Turn window response is not contiguous');
        }
        const liveTurnId = [...(this.state.sessions.get(request.sessionId)?.dialogTurns ?? [])]
          .reverse()
          .find(turn => !['completed', 'cancelled', 'error'].includes(turn.status))?.id;
        const turns = this.convertToDialogTurns(response.turns, {
          activeTurnId: liveTurnId,
        });
        const incomingRange: LoadedTurnRange = {
          startOrdinal: response.startOrdinal,
          endOrdinalExclusive: response.endOrdinalExclusive,
          turns,
          lastAccessedAt: Date.now(),
          source: request.source,
        };
        const currentCatalog = this.sessionHistoryViews.get(request.sessionId)?.catalog;
        const range = this.state.sessions.has(request.sessionId)
          && (!currentCatalog || currentCatalog.revision === response.catalogRevision)
          ? this.cacheSessionLoadedTurnRange(
            request.sessionId,
            incomingRange,
            undefined,
            request.targetOrdinal,
          )
          : incomingRange;
        return {
          status: 'ready',
          sessionId: request.sessionId,
          targetOrdinal: request.targetOrdinal,
          targetTurnId: response.targetTurnId,
          navigationGeneration: request.generation,
          isCurrent: this.isSessionTurnWindowRequestCurrent(
            request.sessionId,
            request.generation,
            request.targetOrdinal,
            request.source,
          ),
          cacheHit: false,
          range,
          catalog: request.catalog,
        };
      }

      const currentCatalog = this.sessionHistoryViews.get(request.sessionId)?.catalog;
      const catalogIsCurrent = !currentCatalog || currentCatalog.revision === request.catalog.revision;
      const isCurrent = catalogIsCurrent && this.isSessionTurnWindowRequestCurrent(
        request.sessionId,
        request.generation,
        request.targetOrdinal,
        request.source,
      );
      if (catalogIsCurrent) {
        this.updateAuthoritativeSessionTurnCatalog(request.sessionId, response.catalog);
      }
      if (response.status === 'stale' && request.staleRetryCount === 0 && isCurrent) {
        const relocatedEntry = request.originalTargetTurnId
          ? response.catalog.entries.find(entry => entry.turnId === request.originalTargetTurnId)
          : response.catalog.entries.find(
            entry => entry.storageTurnIndex === request.targetStorageTurnIndex,
          );
        if (relocatedEntry) {
          const view = this.sessionHistoryViews.get(request.sessionId);
          if (request.source === 'target' && view) {
            view.pendingTargetOrdinal = relocatedEntry.ordinal;
          }
          return this.loadSessionTurnWindowAttempt({
            ...request,
            targetOrdinal: relocatedEntry.ordinal,
            targetStorageTurnIndex: relocatedEntry.storageTurnIndex,
            originalTargetTurnId: relocatedEntry.turnId ?? request.originalTargetTurnId,
            catalog: response.catalog,
            generation: view?.navigationGeneration ?? request.generation,
            staleRetryCount: 1,
          });
        }
        return {
          status: 'not-found',
          sessionId: request.sessionId,
          targetOrdinal: request.targetOrdinal,
          targetTurnId: request.originalTargetTurnId,
          navigationGeneration: request.generation,
          isCurrent,
          cacheHit: false,
          catalog: response.catalog,
        };
      }

      return {
        status: response.status,
        sessionId: request.sessionId,
        targetOrdinal: request.targetOrdinal,
        targetTurnId: request.originalTargetTurnId,
        navigationGeneration: request.generation,
        isCurrent,
        cacheHit: false,
        catalog: response.catalog,
      };
    } finally {
      releaseWindowProtection();
    }
  }

  public releaseSessionHistoryCompletionAfterInitialPaint(
    sessionId: string,
    options?: FullHistoryHydrationReleaseOptions
  ): boolean {
    this.activeSurface.relaySessionHistory.get(sessionId)?.markPresented();
    const session = this.state.sessions.get(sessionId);
    // Warm one adjacent range without changing the rendered tail. The native
    // history shell intentionally leaves blank space below a short last Turn;
    // cached older Turns are presented only when the reader asks for them.
    if (getActiveSurfaceId() === 'local' && session?.isPartial && resourceBudget.canPrefetch()
      && session.turnCatalog?.sessionId === sessionId && this.state.activeSessionId === sessionId) {
      const first = canonicalSessionTurns(session)[0];
      const firstOrdinal = session.turnCatalog.entries.find(entry => entry.turnId === first?.id)?.ordinal;
      if (firstOrdinal !== undefined && firstOrdinal > 0) {
        void this.loadPreviousSessionTurnWindow(sessionId, firstOrdinal - 1)
          .catch(error => {
            if (!isSurfaceChangedError(error)) log.debug('Adjacent session history prefetch stopped', { sessionId, error });
          });
      }
    }
    let released = false;
    for (const request of this.fullHistoryHydrationRequests.values()) {
      if (!this.ownedByActiveSurface(request) || request.sessionId !== sessionId) {
        continue;
      }
      if (!request.releaseAfterInitialPaint) {
        continue;
      }
      request.releaseAfterInitialPaint(options);
      released = true;
    }
    return released;
  }

  private shouldDeferFullHistoryProjection(sessionId: string, remote: boolean, _requireActiveSession: boolean): boolean {
    if (this.fullHistoryProjectionApplyRequests.has(sessionId)) {
      return false;
    }

    if (remote) {
      return true;
    }

    return this.state.activeSessionId === sessionId;
  }

  private setDeferredFullHistoryProjection(
    sessionId: string,
    projection: DeferredFullHistoryProjection
  ): void {
    this.deferredFullHistoryProjections.delete(sessionId);
    this.deferredFullHistoryProjections.set(sessionId, projection);

    while (this.deferredFullHistoryProjections.size > MAX_DEFERRED_FULL_HISTORY_PROJECTIONS) {
      const oldestSessionId = this.deferredFullHistoryProjections.keys().next().value;
      if (!oldestSessionId) {
        break;
      }

      this.deferredFullHistoryProjections.delete(oldestSessionId);
      this.fullHistoryProjectionApplyRequests.delete(oldestSessionId);
      startupTrace.markPhase('historical_session_full_hydrate_deferred_projection_evicted', {
        sessionId: oldestSessionId,
        reason: 'cache-limit',
      });
    }
  }

  private applyDeferredSessionHistoryProjection(sessionId: string, reason: string): boolean {
    const projection = this.deferredFullHistoryProjections.get(sessionId);
    if (!projection) {
      return false;
    }

    if (projection.remote && !this.fullHistoryProjectionApplyRequests.has(sessionId)) {
      startupTrace.markPhase('historical_session_full_hydrate_remote_projection_blocked', {
        remote: true,
        sessionId,
        reason,
        turnCount: projection.dialogTurns.length,
      });
      return false;
    }

    const result = this.applyCompletedSessionHistoryProjection(sessionId, projection);
    if (result.applied) {
      this.deferredFullHistoryProjections.delete(sessionId);
      this.fullHistoryProjectionApplyRequests.delete(sessionId);
      startupTrace.markPhase('historical_session_full_hydrate_deferred_projection_applied', {
        remote: projection.remote,
        sessionId,
        reason,
        turnCount: projection.dialogTurns.length,
        preservedTurnCount: result.preservedTurnCount,
      });
    }

    return result.applied;
  }

  public revealPreviousSessionHistoryWindow(
    sessionId: string,
    reason: string,
    turnLimit: number = HISTORICAL_SESSION_PREVIOUS_WINDOW_TURN_COUNT
  ): boolean {
    const projection = this.deferredFullHistoryProjections.get(sessionId);
    if (!projection) {
      return false;
    }

    const boundedTurnLimit = Math.max(1, Math.floor(turnLimit));
    let revealed = false;
    let revealedTurnCount = 0;
    let loadedTurnCount = 0;
    let totalTurnCount = projection.dialogTurns.length;
    let remainingBefore = 0;
    let nextExpectedDialogTurnIds: string[] = [];

    this.setState(prev => {
      if (projection.requireActiveSession && !projection.remote && prev.activeSessionId !== sessionId) {
        return prev;
      }

      const session = prev.sessions.get(sessionId);
      if (!session || session.historyState !== 'ready' || session.dialogTurns.length === 0) {
        return prev;
      }

      const firstLoadedTurnId = session.dialogTurns[0]?.id;
      if (!firstLoadedTurnId) {
        return prev;
      }

      const firstLoadedIndex = projection.dialogTurns.findIndex(turn => turn.id === firstLoadedTurnId);
      if (firstLoadedIndex <= 0) {
        return prev;
      }

      const startIndex = Math.max(0, firstLoadedIndex - boundedTurnLimit);
      const currentTurnIds = new Set(session.dialogTurns.map(turn => turn.id));
      const previousWindow = projection.dialogTurns
        .slice(startIndex, firstLoadedIndex)
        .filter(turn => !currentTurnIds.has(turn.id));
      if (previousWindow.length === 0) {
        return prev;
      }

      const currentDialogTurnsById = new Map(session.dialogTurns.map(turn => [turn.id, turn]));
      const projectionDialogTurnIds = new Set(projection.dialogTurns.map(turn => turn.id));
      const mergedDialogTurns = [
        ...previousWindow.map(turn => currentDialogTurnsById.get(turn.id) ?? turn),
        ...session.dialogTurns,
      ];
      nextExpectedDialogTurnIds = [];
      for (const turn of mergedDialogTurns) {
        if (!projectionDialogTurnIds.has(turn.id)) {
          break;
        }
        nextExpectedDialogTurnIds.push(turn.id);
      }
      revealed = true;
      revealedTurnCount = previousWindow.length;
      loadedTurnCount = canonicalSessionTurns({ dialogTurns: mergedDialogTurns }).length;
      totalTurnCount = Math.max(
        session.totalTurnCount ?? 0,
        projection.dialogTurns.length,
        loadedTurnCount,
      );
      remainingBefore = startIndex;

      const restoredAgentType = resolveRestoredAgentType(
        projection.restoredSessionInfo?.agentType, session.mode, session.config.agentType,
      );
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        dialogTurns: mergedDialogTurns,
        isPartial: remainingBefore > 0,
        loadedTurnCount,
        totalTurnCount,
        contextRestoreState:
          session.contextRestoreState === 'ready' ? 'ready' : projection.contextRestoreState,
        config: { ...session.config, agentType: restoredAgentType },
        mode: restoredAgentType,
        lastUserDialogMode: projection.restoredLastUserDialogMode,
        lastSubmittedMode:
          projection.restoredSessionInfo?.lastSubmittedAgentType ?? session.lastSubmittedMode,
      });

      return {
        ...prev,
        sessions: newSessions,
      };
    });

    if (!revealed) {
      return false;
    }

    if (remainingBefore === 0) {
      this.deferredFullHistoryProjections.delete(sessionId);
      this.fullHistoryProjectionApplyRequests.delete(sessionId);
    } else if (nextExpectedDialogTurnIds.length > 0) {
      this.deferredFullHistoryProjections.set(sessionId, {
        ...projection,
        expectedDialogTurnIds: nextExpectedDialogTurnIds,
      });
    }

    startupTrace.markPhase('historical_session_deferred_window_revealed', {
      remote: projection.remote,
      sessionId,
      reason,
      turnLimit: boundedTurnLimit,
      revealedTurnCount,
      loadedTurnCount,
      totalTurnCount,
      remainingBefore,
    });
    return true;
  }

  private applyCompletedSessionHistoryProjection(
    sessionId: string,
    projection: DeferredFullHistoryProjection
  ): { applied: boolean; preservedTurnCount: number } {
    let applied = false;
    let preservedTurnCount = 0;

    this.setState(prev => {
      if (projection.requireActiveSession && !projection.remote && prev.activeSessionId !== sessionId) {
        return prev;
      }

      const session = prev.sessions.get(sessionId);
      if (!session || session.historyState !== 'ready') {
        return prev;
      }

      const currentDialogTurns = session.dialogTurns;
      const currentDialogTurnIds = currentDialogTurns.map(turn => turn.id);
      const canMergeCurrentTurns =
        areStringArraysEqual(currentDialogTurnIds, projection.expectedDialogTurnIds) ||
        startsWithStringArray(currentDialogTurnIds, projection.expectedDialogTurnIds);
      if (!canMergeCurrentTurns) {
        return prev;
      }

      const currentDialogTurnsById = new Map(currentDialogTurns.map(turn => [turn.id, turn]));
      const restoredDialogTurnIds = new Set(projection.dialogTurns.map(turn => turn.id));
      const appendedCurrentDialogTurns = currentDialogTurns
        .slice(projection.expectedDialogTurnIds.length)
        .filter(turn => !restoredDialogTurnIds.has(turn.id));
      const mergedDialogTurns = [
        ...projection.dialogTurns.map(turn => currentDialogTurnsById.get(turn.id) ?? turn),
        ...appendedCurrentDialogTurns,
      ];
      const mergedCanonicalTurnCount = canonicalSessionTurns({ dialogTurns: mergedDialogTurns }).length;
      preservedTurnCount = mergedDialogTurns.reduce(
        (count, turn) => count + (currentDialogTurnsById.get(turn.id) === turn ? 1 : 0),
        0,
      );
      const restoredAgentType = resolveRestoredAgentType(
        projection.restoredSessionInfo?.agentType, session.mode, session.config.agentType,
      );
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        dialogTurns: mergedDialogTurns,
        isPartial: false,
        loadedTurnCount: mergedCanonicalTurnCount,
        totalTurnCount: Math.max(
          session.totalTurnCount ?? 0,
          projection.dialogTurns.length,
          mergedCanonicalTurnCount,
        ),
        contextRestoreState:
          session.contextRestoreState === 'ready' ? 'ready' : projection.contextRestoreState,
        config: { ...session.config, agentType: restoredAgentType },
        mode: restoredAgentType,
        lastUserDialogMode: projection.restoredLastUserDialogMode,
        lastSubmittedMode:
          projection.restoredSessionInfo?.lastSubmittedAgentType ?? session.lastSubmittedMode,
      });
      applied = true;

      return {
        ...prev,
        sessions: newSessions,
      };
    });

    if (applied) {
      this.seedSessionHistoryLoadedRanges(sessionId, 'initial-tail');
    }

    return { applied, preservedTurnCount };
  }

  private async completeSessionHistoryLoad(
    request: CompleteSessionHistoryLoadRequest
  ): Promise<void> {
    const fullTraceId = `${request.initialSessionTraceId}-full`;
    const startedAt = nowMs();
    const remote = isRemoteTraceContext(request.remoteConnectionId, request.remoteSshHost);
    if (request.requireActiveSession === true && !remote && this.state.activeSessionId !== request.sessionId) {
      startupTrace.markPhase('historical_session_full_hydrate_skipped', {
        remote,
        sessionId: request.sessionId,
        sessionTraceId: fullTraceId,
        reason: 'inactive-before-start',
      });
      return;
    }
    startupTrace.markPhase('historical_session_full_hydrate_start', {
      remote,
      sessionId: request.sessionId,
      sessionTraceId: fullTraceId,
      loadedTurnCount: request.expectedDialogTurnIds.length,
    });

    const scope = getActiveSurfaceScope();
    const { agentAPI } = await import('@/infrastructure/api/service-api/AgentAPI');
    const restored = await agentAPI.restoreSessionView(
      request.sessionId,
      request.workspaceId,
      fullTraceId,
      request.includeInternal,
      undefined,
    );
    scope.assertCurrent('completeSessionHistoryLoad');

    if (request.requireActiveSession === true && !remote && this.state.activeSessionId !== request.sessionId) {
      startupTrace.markPhase('historical_session_full_hydrate_skipped', {
        remote,
        sessionId: request.sessionId,
        sessionTraceId: fullTraceId,
        reason: 'inactive-after-restore',
        ...sessionViewRestoreTimingTraceFields(restored.timings),
        durationMs: elapsedMs(startedAt),
      });
      return;
    }

    if (restored.turnCatalog?.sessionId === request.sessionId) {
      this.setState(prev => {
        const session = prev.sessions.get(request.sessionId);
        if (!session) {
          return prev;
        }
        const turnCatalog = selectPreferredTurnCatalog(session.turnCatalog, restored.turnCatalog);
        if (turnCatalog === session.turnCatalog) {
          return prev;
        }

        const newSessions = new Map(prev.sessions);
        newSessions.set(request.sessionId, {
          ...session,
          turnCatalog,
        });
        return {
          ...prev,
          sessions: newSessions,
        };
      });
    }

    const convertStartedAt = nowMs();
    const activeTurnId = isBackendSessionActivelyProcessing(restored.session.state)
      ? restored.turns[restored.turns.length - 1]?.turnId
      : undefined;
    const dialogTurns = this.convertToDialogTurns(restored.turns, { activeTurnId });
    const restoredLastUserDialogMode =
      restored.session.lastUserDialogAgentType || this.deriveLastUserDialogMode(dialogTurns);
    const contextRestoreState: SessionContextRestoreState =
      restored.contextRestoreState === 'ready' ? 'ready' : 'pending';
    startupTrace.markPhase('historical_session_full_hydrate_convert_end', {
      remote,
      sessionId: request.sessionId,
      sessionTraceId: fullTraceId,
      turnCount: dialogTurns.length,
      durationMs: elapsedMs(convertStartedAt),
    });

    const projection: DeferredFullHistoryProjection = {
      remote,
      requireActiveSession: request.requireActiveSession === true,
      expectedDialogTurnIds: request.expectedDialogTurnIds,
      dialogTurns,
      contextRestoreState,
      restoredSessionInfo: restored.session,
      restoredLastUserDialogMode,
    };
    let applied = false;
    let preservedTurnCount = 0;
    if (this.shouldDeferFullHistoryProjection(request.sessionId, remote, request.requireActiveSession === true)) {
      this.setDeferredFullHistoryProjection(request.sessionId, projection);
      startupTrace.markPhase('historical_session_full_hydrate_deferred_projection', {
        remote,
        sessionId: request.sessionId,
        sessionTraceId: fullTraceId,
        turnCount: dialogTurns.length,
      });
    } else {
      const result = this.applyCompletedSessionHistoryProjection(request.sessionId, projection);
      applied = result.applied;
      preservedTurnCount = result.preservedTurnCount;
      if (applied) {
        this.deferredFullHistoryProjections.delete(request.sessionId);
        this.fullHistoryProjectionApplyRequests.delete(request.sessionId);
      }
    }

    startupTrace.markPhase('historical_session_full_hydrate_end', {
      remote,
      sessionId: request.sessionId,
      sessionTraceId: fullTraceId,
      turnCount: dialogTurns.length,
      applied,
      preservedTurnCount,
      ...sessionViewRestoreTimingTraceFields(restored.timings),
      durationMs: elapsedMs(startedAt),
    });
    if (applied) {
      markPhaseAfterAnimationFrames(startupTrace, 'historical_session_full_hydrate_after_state_commit_frame', {
        remote,
        sessionId: request.sessionId,
        sessionTraceId: fullTraceId,
        turnCount: dialogTurns.length,
        durationMs: elapsedMs(startedAt),
      }, {
        frameCount: 2,
      });
    }
  }

  public getUnreadRevision(): number {
    return this.unreadRevision;
  }

  public getNavStatusRevision(): number {
    return this.navStatusRevision;
  }

  public setState(updater: (prevState: FlowChatState) => FlowChatState): void {
    const prevState = this.state;
    const newState = updater(prevState);
    this.state = newState;
    if (newState.sessions !== prevState.sessions) {
      if (this.streamingUnreadSkipDepth === 0) {
        this.unreadRevision += 1;
      }
      if (this.streamingNavSkipDepth === 0) {
        this.navStatusRevision += 1;
      }
    }
    this.scheduleHistoryBudget();
    
    if (!this.silentMode) {
      recordStoreWrite('FlowChatStore');
      const notifyStartedAt = nowMs();
      // Notify plain listeners (backward compat)
      this.listeners.forEach(listener => {
        try {
          listener(newState);
        } catch (error) {
          console.error('[FlowChatStore] Listener threw an error, skipping:', error);
        }
      });

      // Notify selector listeners
      this.selectorListeners.forEach(entry => {
        try {
          const nextValue = entry.selector(newState);
          if (!entry.hasLastValue || !entry.isEqual(entry.lastValue, nextValue)) {
            entry.lastValue = nextValue;
            entry.hasLastValue = true;
            entry.callback(nextValue);
          }
        } catch (error) {
          console.error('[FlowChatStore] Selector listener threw an error, skipping:', error);
        }
      });
      recordHistogramSample('flowChat.store.notifyMs', elapsedMs(notifyStartedAt));
    }
  }

  private beginStateBatch(): void {
    if (this.stateBatchDepth === 0) {
      this.stateBatchInitialState = this.state;
      this.stateBatchRestoreSilentMode = this.silentMode;
      this.silentMode = true;
    }
    this.stateBatchDepth += 1;
  }

  private endStateBatch(scope: SurfaceScope): void {
    this.stateBatchDepth = Math.max(0, this.stateBatchDepth - 1);
    if (this.stateBatchDepth !== 0) return;

    const shouldNotify = !this.stateBatchRestoreSilentMode
      && scope.isCurrent()
      && this.state !== this.stateBatchInitialState;
    this.silentMode = this.stateBatchRestoreSilentMode;
    this.stateBatchInitialState = undefined;
    this.stateBatchRestoreSilentMode = false;
    if (shouldNotify) this.notifyListeners();
  }
  
  /**
   * Silent state update (does not trigger listeners)
   * Used for batch updates, call notifyListeners() after completion
   */
  public setStateSilent(updater: (prevState: FlowChatState) => FlowChatState): void {
    const prevSilentMode = this.silentMode;
    this.silentMode = true;
    try {
      this.setState(updater);
    } finally {
      this.silentMode = prevSilentMode;
    }
  }
  
  /**
   * Manually notify all listeners (call after batch updates complete)
   */
  public notifyListeners(): void {
    this.listeners.forEach(listener => {
      try {
        listener(this.state);
      } catch (error) {
        console.error('[FlowChatStore] Listener threw an error during notifyListeners, skipping:', error);
      }
    });
    this.selectorListeners.forEach(entry => {
      try {
        const nextValue = entry.selector(this.state);
        if (!entry.hasLastValue || !entry.isEqual(entry.lastValue, nextValue)) {
          entry.lastValue = nextValue;
          entry.hasLastValue = true;
          entry.callback(nextValue);
        }
      } catch (error) {
        console.error('[FlowChatStore] Selector listener threw an error during notifyListeners, skipping:', error);
      }
    });
  }
  
  public beginSilentMode(): void {
    this.silentMode = true;
  }
  
  public endSilentMode(): void {
    this.silentMode = false;
    this.notifyListeners();
  }

  private collectCascadeSessionIds(
    rootSessionId: string,
    sessions: Map<string, Session>
  ): string[] {
    if (!sessions.has(rootSessionId)) {
      return [];
    }

    const childSessionIdsByParent = new Map<string, string[]>();
    sessions.forEach(session => {
      const parentSessionId = session.parentSessionId;
      if (!parentSessionId) {
        return;
      }

      const existing = childSessionIdsByParent.get(parentSessionId) || [];
      existing.push(session.sessionId);
      childSessionIdsByParent.set(parentSessionId, existing);
    });

    const visited = new Set<string>();
    const orderedSessionIds: string[] = [];

    const visit = (sessionId: string): void => {
      if (visited.has(sessionId)) {
        return;
      }

      visited.add(sessionId);
      const childSessionIds = childSessionIdsByParent.get(sessionId) || [];
      childSessionIds.forEach(childSessionId => {
        visit(childSessionId);
      });
      orderedSessionIds.push(sessionId);
    };

    visit(rootSessionId);
    return orderedSessionIds;
  }

  public getCascadeSessionIds(sessionId: string): string[] {
    return this.collectCascadeSessionIds(sessionId, this.state.sessions);
  }

  public subscribe(listener: (state: FlowChatState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeSelector<T>(
    selector: (state: FlowChatState) => T,
    callback: (selected: T) => void,
    options?: { isEqual?: (a: T, b: T) => boolean },
  ): () => void {
    const entry: SelectorListener<T> = {
      selector,
      callback,
      isEqual: options?.isEqual ?? Object.is,
      lastValue: undefined,
      hasLastValue: false,
    };
    this.selectorListeners.add(entry);
    return () => {
      this.selectorListeners.delete(entry);
    };
  }

  /**
   * Register a callback to persist unread completion changes.
   * Called by FlowChatManager during initialization.
   */
  public registerPersistUnreadCompletionCallback(
    callback: (sessionId: string, value: 'completed' | 'error' | 'interrupted' | undefined, receipt?: SessionLastTurn) => void
  ): void {
    this.onPersistUnreadCompletion = callback;
  }

  private deriveLastUserDialogMode(dialogTurns: DialogTurn[]): string | undefined {
    for (let index = dialogTurns.length - 1; index >= 0; index -= 1) {
      const turn = dialogTurns[index];
      const kind = turn.kind || 'user_dialog';
      const agentType = turn.agentType?.trim();
      if (kind === 'user_dialog' && agentType) {
        return agentType;
      }
    }

    return undefined;
  }

  public createSession(
    sessionId: string,
    config: SessionConfig,
    _unused?: undefined,
    title?: string,
    maxContextTokens?: number,
    mode?: string,
    workspacePath?: string,
    remoteConnectionId?: string,
    remoteSshHost?: string,
    titleDescriptor?: SessionTitleDescriptor,
    draft?: Session['draft'],
  ): void {
    import('../state-machine').then(({ stateMachineManager }) => {
      stateMachineManager.getOrCreate(sessionId);
    });
    
    this.setState(prev => {
      const internal = isInternalRuntimeSessionId(sessionId);
      const relationship = normalizeSessionRelationship({ sessionKind: internal ? 'subagent' : 'normal' });
      const titleState = deriveSessionTitleState(titleDescriptor);
      const session: Session = {
        sessionId,
        title:
          titleState.title ||
          title ||
          i18nService.t('flow-chat:session.new'),
        titleSource: titleState.titleSource,
        titleI18nKey: titleState.titleI18nKey,
        titleI18nParams: titleState.titleI18nParams,
        titleStatus: undefined,
        dialogTurns: [],
        status: 'idle',
        config,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastFinishedAt: undefined,
        error: null,
        historyState: 'new',
        maxContextTokens: maxContextTokens || 128128,
        mode: mode || 'Standard',
        lastUserDialogMode: undefined,
        lastSubmittedMode: undefined,
        draft,
        workspacePath,
        projectWorkspacePath: config.projectWorkspacePath,
        workspaceId: config.workspaceId,
        projectWorkspaceId: config.projectWorkspaceId,
        remoteConnectionId,
        remoteSshHost,
        parentSessionId: relationship.parentSessionId,
        sessionKind: relationship.sessionKind,
        parentToolCallId: relationship.parentToolCallId,
        subagentType: relationship.subagentType,
        continuationPolicy: relationship.continuationPolicy,
        btwThreads: [],
        btwOrigin: relationship.btwOrigin,
        isTransient: false,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, session);

      return {
        ...prev,
        sessions: newSessions,
        activeSessionId: internal ? prev.activeSessionId : sessionId
      };
    });
  }

  /**
   * Add a session created externally (e.g., from mobile remote) without switching the active session.
   * workspacePath is stored on the session so the sidebar can filter by current workspace.
   */
  public addExternalSession(
    sessionId: string,
    title: string,
    mode: string,
    workspacePath?: string,
    meta?: {
      parentSessionId?: string;
      sessionKind?: SessionKind;
      btwOrigin?: Session['btwOrigin'];
      parentToolCallId?: string;
      subagentType?: string;
      continuationPolicy?: Session['continuationPolicy'];
      isTransient?: boolean;
      agentBackedTransient?: boolean;
      /** See `Session.externalPlaceholder`. */
      externalPlaceholder?: boolean;
      /** The host already holds earlier Turns; opening must hydrate them. */
      persistedHistory?: boolean;
      deepReviewRunManifest?: Session['deepReviewRunManifest'];
      focusedReviewDisplayLabel?: Session['focusedReviewDisplayLabel'];
      reviewTargetEvidence?: Session['reviewTargetEvidence'];
      reviewTargetFilePaths?: Session['reviewTargetFilePaths'];
      projectWorkspacePath?: string;
      projectWorkspaceId?: string;
      executionTarget?: Session['config']['executionTarget'];
      workspaceId?: string;
      modelName?: string;
    },
    remoteConnectionId?: string,
    remoteSshHost?: string
  ): void {
    import('../state-machine').then(({ stateMachineManager }) => {
      stateMachineManager.getOrCreate(sessionId);
    });

    this.setState(prev => {
      if (prev.sessions.has(sessionId)) {
        return prev;
      }

      // A missed link on a mixed-version host must not turn the child's first
      // live event into a normal (and selectable) remote placeholder.
      const relationship = normalizeSessionRelationship(isInternalRuntimeSessionId(sessionId)
        ? { ...meta, sessionKind: 'subagent' } : meta);
      const session: Session = {
        sessionId,
        title: title || i18nService.t('flow-chat:session.new'),
        titleSource: 'text',
        titleI18nKey: undefined,
        titleI18nParams: undefined,
        titleStatus: 'generated',
        dialogTurns: [],
        status: 'idle',
        config: {
          maxContextTokens: 128128,
          autoCompact: true,
          enableTools: true,
          workspacePath,
          projectWorkspacePath: meta?.projectWorkspacePath,
          executionTarget: meta?.executionTarget,
          workspaceId: meta?.workspaceId,
          projectWorkspaceId: meta?.projectWorkspaceId,
          ...(meta?.modelName?.trim() ? { modelName: meta.modelName.trim() } : {}),
        } as any,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastFinishedAt: undefined,
        error: null,
        maxContextTokens: 128128,
        mode: mode || 'Standard',
        lastUserDialogMode: undefined,
        lastSubmittedMode: undefined,
        isHistorical: meta?.persistedHistory === true,
        historyState: meta?.persistedHistory ? 'metadata-only' : 'new',
        externalPlaceholder: meta?.externalPlaceholder || undefined,
        workspacePath,
        projectWorkspacePath: meta?.projectWorkspacePath,
        workspaceId: meta?.workspaceId,
        projectWorkspaceId: meta?.projectWorkspaceId,
        remoteConnectionId,
        remoteSshHost,
        parentSessionId: relationship.parentSessionId,
        sessionKind: relationship.sessionKind,
        parentToolCallId: relationship.parentToolCallId,
        subagentType: relationship.subagentType,
        continuationPolicy: relationship.continuationPolicy,
        btwThreads: [],
        btwOrigin: relationship.btwOrigin,
        deepReviewRunManifest: meta?.deepReviewRunManifest,
        focusedReviewDisplayLabel: meta?.focusedReviewDisplayLabel,
        reviewTargetEvidence: meta?.reviewTargetEvidence,
        reviewTargetFilePaths: meta?.reviewTargetFilePaths,
        isTransient: meta?.isTransient ?? false,
        agentBackedTransient: meta?.agentBackedTransient ?? false,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, session);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  /**
   * Correct a remote-driven placeholder once an event names its owning
   * workspace (an earlier event, such as image analysis, may have carried no
   * binding). Sessions loaded from the host are never rebound here.
   */
  public rebindExternalPlaceholder(sessionId: string, binding: {
    workspaceId?: string;
    workspacePath?: string;
    projectWorkspacePath?: string;
    executionTarget?: Session['config']['executionTarget'];
    remoteConnectionId?: string;
    remoteSshHost?: string;
    persistedHistory?: boolean;
  }): void {
    this.setState(prev => {
      const existing = prev.sessions.get(sessionId);
      if (!existing?.externalPlaceholder || !binding.workspaceId) return prev;
      const historyState = binding.persistedHistory && existing.historyState === 'new'
        ? 'metadata-only' as const
        : existing.historyState;
      if (existing.workspaceId === binding.workspaceId && historyState === existing.historyState) return prev;
      const projectWorkspacePath = binding.projectWorkspacePath || binding.workspacePath;
      const sessions = new Map(prev.sessions);
      sessions.set(sessionId, {
        ...existing,
        workspaceId: binding.workspaceId,
        workspacePath: binding.workspacePath ?? existing.workspacePath,
        projectWorkspacePath: projectWorkspacePath ?? existing.projectWorkspacePath,
        remoteConnectionId: binding.remoteConnectionId,
        remoteSshHost: binding.remoteSshHost,
        isHistorical: existing.isHistorical || historyState === 'metadata-only',
        historyState,
        config: {
          ...existing.config,
          workspaceId: binding.workspaceId,
          workspacePath: binding.workspacePath ?? existing.config.workspacePath,
          projectWorkspacePath: projectWorkspacePath ?? existing.config.projectWorkspacePath,
          executionTarget: binding.executionTarget ?? existing.config.executionTarget,
        },
      });
      return { ...prev, sessions };
    });
  }

  public switchSession(sessionId: string): void {
    const previousSessionId = this.state.activeSessionId;
    // Native child runs are addressable in their parent's tool / auxiliary pane,
    // not a primary selection that would open a workspace tab.
    const targetSession = this.state.sessions.get(sessionId);
    if (targetSession?.sessionKind === 'subagent' || isInternalRuntimeSessionId(sessionId)) return;
    const targetSessionExists = Boolean(targetSession);
    if (targetSessionExists && previousSessionId === sessionId) {
      return;
    }
    if (targetSessionExists && previousSessionId !== sessionId) {
      this.invalidateSessionTurnNavigationIntents();
    }
    if (targetSessionExists && previousSessionId && previousSessionId !== sessionId) {
      this.cancelLocalSessionHistoryCompletion(previousSessionId, 'session-switch');
    }

    let sessionMode: string | undefined;
    
    this.setState(prev => {
      if (!prev.sessions.has(sessionId)) return prev;
      
      const session = prev.sessions.get(sessionId)!;
      sessionMode = session.mode;
      
      const updatedSession = {
        ...session,
        lastActiveAt: Date.now()
      };
      
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
        activeSessionId: sessionId
      };
    });
    
    window.dispatchEvent(new CustomEvent('openbitfun:session-switched', {
      detail: { sessionId, mode: sessionMode || 'Standard' }
    }));

    if (targetSessionExists && previousSessionId !== sessionId) {
      this.scheduleActiveLegacyPartialSessionHistoryCompletion(sessionId, 'session-switch');
    }
  }

  /**
   * Update session mode
   * @param sessionId Session ID
   * @param mode Mode ID (e.g., 'Standard', 'Plan')
   */
  public updateSessionMode(sessionId: string, mode: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      if (session.mode === mode) return prev;

      const updatedSession = {
        ...session,
        mode,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Record the mode used by the most recent user submission accepted by the runtime.
   * Unlike `lastUserDialogMode`, this does not rewind when history is rolled back.
   */
  public updateSessionLastSubmittedMode(sessionId: string, mode: string): void {
    const normalizedMode = mode.trim();
    if (!normalizedMode) {
      return;
    }

    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || session.lastSubmittedMode === normalizedMode) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        lastSubmittedMode: normalizedMode,
        lastActiveAt: Date.now(),
      });

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public setGoalModeActive(sessionId: string, active: boolean): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      if (Boolean(session.goalModeActive) === active) return prev;

      const updatedSession = {
        ...session,
        goalModeActive: active,
        lastActiveAt: Date.now(),
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public setThreadGoal(
    sessionId: string,
    goal: Session['threadGoal'] | null
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const active =
        Boolean(goal) &&
        (goal!.status === 'active' || goal!.status === 'budgetLimited');

      const prevGoal = session.threadGoal;
      const sameGoal =
        (prevGoal == null && goal == null) ||
        (prevGoal != null &&
          goal != null &&
          prevGoal.goalId === goal.goalId &&
          prevGoal.status === goal.status &&
          prevGoal.objective === goal.objective &&
          prevGoal.updatedAt === goal.updatedAt &&
          prevGoal.tokensUsed === goal.tokensUsed &&
          prevGoal.tokenBudget === goal.tokenBudget &&
          prevGoal.timeUsedSeconds === goal.timeUsedSeconds &&
          (prevGoal.autoContinuationCount ?? 0) === (goal.autoContinuationCount ?? 0));

      if (sameGoal && Boolean(session.goalModeActive) === active) {
        return prev;
      }

      const updatedSession = {
        ...session,
        threadGoal: goal ?? undefined,
        goalModeActive: active,
        lastActiveAt: Date.now(),
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public updateSessionModelName(sessionId: string, modelName: string | undefined): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const normalizedModelName = modelName === undefined ? undefined : modelName.trim() || 'primary';
      if (session.config.modelName?.trim() === normalizedModelName) {
        return prev;
      }

      const updatedSession = {
        ...session,
        config: {
          ...session.config,
          modelName: normalizedModelName,
        },
        lastActiveAt: Date.now(),
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  /**
   * Synchronize an assistant workspace's harness engine / default model changes
   * into its unmaterialized drafts and empty sessions so the composer & model
   * selector dynamically adapt without requiring a new session or restart.
   */
  public syncAssistantHarness(
    workspaceId: string,
    harnessType: string | undefined,
    harnessModelId?: string,
  ): void {
    const trimmedWorkspaceId = workspaceId.trim();
    if (!trimmedWorkspaceId) return;

    const normalizedHarness = harnessType?.trim() || 'builtin';
    const nextAgentType = normalizedHarness.toLowerCase() !== 'builtin'
      ? `acp:${normalizedHarness}`
      : 'Claw';
    const isNextAcp = nextAgentType.startsWith('acp:');
    const normalizedModel = harnessModelId?.trim() || undefined;

    this.setState(prev => {
      let mutated = false;
      const newSessions = new Map(prev.sessions);

      for (const [sessionId, session] of prev.sessions.entries()) {
        const ownsWorkspace =
          session.workspaceId === trimmedWorkspaceId ||
          session.config.workspaceId === trimmedWorkspaceId;
        if (!ownsWorkspace) continue;

        const isAdaptableEmptySession =
          Boolean(session.draft) ||
          (session.dialogTurns.length === 0 &&
            !session.isHistorical &&
            (session.persistedTurnCount ?? 0) === 0);
        if (!isAdaptableEmptySession) continue;

        const prevAgentType = session.config.agentType || session.mode;
        const engineChanged = prevAgentType !== nextAgentType;
        const nextModelName = harnessModelId !== undefined
          ? normalizedModel
          : (engineChanged ? undefined : session.config.modelName);

        if (
          !engineChanged &&
          session.mode === nextAgentType &&
          session.config.agentType === nextAgentType &&
          session.config.modelName === nextModelName
        ) {
          continue;
        }

        mutated = true;
        newSessions.set(sessionId, {
          ...session,
          mode: nextAgentType,
          config: {
            ...session.config,
            agentType: nextAgentType,
            modelName: nextModelName,
            ...(isNextAcp
              ? { modelPoolId: undefined, modelPoolBinding: undefined }
              : {}),
          },
          lastActiveAt: Date.now(),
        });
      }

      if (!mutated) return prev;
      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public markBtwModelSelectionExplicit(sessionId: string): void {
    this.setState(state => {
      const session = state.sessions.get(sessionId);
      if (!session || session.sessionKind !== 'btw' || session.dialogTurns.length > 0) return state;
      return { ...state, sessions: new Map(state.sessions).set(sessionId, {
        ...session, config: { ...session.config, btwModelSelectionExplicit: true },
      }) };
    });
  }

  public updateSessionModelPool(
    sessionId: string, poolId: string | undefined,
    binding?: import('@/infrastructure/api/service-api/ModelPoolAPI').ModelPoolBinding,
    pending = false,
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;
      const sessions = new Map(prev.sessions);
      sessions.set(sessionId, {
        ...session,
        config: { ...session.config, modelPoolId: poolId, modelPoolBinding: binding,
          modelPoolSelectionPending: pending, ...(poolId ? { reasoningPreset: undefined } : {}) },
      });
      return { ...prev, sessions };
    });
  }

  public updateSessionReasoningPreset(sessionId: string, presetId?: string | null): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const normalizedPreset = presetId?.trim() || undefined;
      if (session.config.reasoningPreset === normalizedPreset) return prev;

      const updatedSession = {
        ...session,
        config: {
          ...session.config,
          reasoningPreset: normalizedPreset,
        },
        lastActiveAt: Date.now(),
      };
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);
      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Apply a backend `SessionModelFallbackApplied` notice as a compare-and-swap.
   *
   * The backend emits this while restoring a session whose persisted model is
   * gone. That restore is frequently triggered by the very model update the
   * user just made, so the notice can land *after* the composer already stored
   * the newly picked model. Applying it blindly reverts the user's choice, and
   * the reverted value is what the next send pushes back to the backend.
   *
   * Only apply the fallback while the session still holds the model the backend
   * replaced (or holds no selection yet). Mirrors the CLI guard in
   * `src/apps/cli/src/modes/chat/selection.rs`.
   *
   * Returns whether the fallback was applied.
   */
  public applySessionModelFallback(
    sessionId: string,
    previousModelId: string,
    newModelId: string,
  ): boolean {
    const session = this.state.sessions.get(sessionId);
    if (!session) return false;

    const currentModelName = session.config.modelName?.trim();
    if (currentModelName && currentModelName !== previousModelId.trim()) {
      return false;
    }

    this.updateSessionModelName(sessionId, newModelId);
    return true;
  }

  /** Clear a backend-invalidated reasoning preset without overwriting a newer choice. */
  public applySessionReasoningPresetAutoClear(
    sessionId: string,
    previousPresetId: string,
  ): boolean {
    const session = this.state.sessions.get(sessionId);
    if (
      !session
      || session.config.reasoningPreset?.trim() !== previousPresetId.trim()
    ) {
      return false;
    }

    this.updateSessionReasoningPreset(sessionId, undefined);
    return true;
  }

  /** Update the target-owned model choice before an observer job is submitted. */
  public updateSessionDispatchModel(sessionId: string, modelName: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      const normalizedModelName = modelName.trim();
      if (
        !session
        || !normalizedModelName
        || session.config.dispatchModel === normalizedModelName
      ) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        config: {
          ...session.config,
          dispatchModel: normalizedModelName,
          dispatchReasoningPreset: 'auto',
        },
        lastActiveAt: Date.now(),
      });
      return { ...prev, sessions: newSessions };
    });
  }

  /** Update the target-owned reasoning choice for the next dispatch turn. */
  public updateSessionDispatchReasoningPreset(sessionId: string, presetId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      const normalizedPreset = presetId.trim();
      if (!session || !normalizedPreset || session.config.dispatchReasoningPreset === normalizedPreset) {
        return prev;
      }
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        config: { ...session.config, dispatchReasoningPreset: normalizedPreset },
        lastActiveAt: Date.now(),
      });
      return { ...prev, sessions: newSessions };
    });
  }

  /** Update the approval policy; the next turn carries it to the target. */
  public updateSessionDispatchApprovalPolicy(
    sessionId: string,
    approvalPolicy: NonNullable<SessionConfig['dispatchApprovalPolicy']>,
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || session.config.dispatchApprovalPolicy === approvalPolicy) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        config: {
          ...session.config,
          dispatchApprovalPolicy: approvalPolicy,
        },
        lastActiveAt: Date.now(),
      });
      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Apply a backend session rebind (worktree isolation toggled on or off).
   * The project root stays put; only the execution directory moves. A binding
   * that reports the owning project fills a project identity the session was
   * created without, and the workspace a session moves away from supplies it
   * when the binding reports none.
   */
  public updateSessionExecutionTarget(
    sessionId: string,
    binding: {
      workspacePath: string;
      projectWorkspacePath: string;
      workspaceId?: string;
      projectWorkspaceId?: string;
      executionTarget: Session['config']['executionTarget'];
    },
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const newSessions = new Map(prev.sessions);
      // A binding that moves this session into an isolated execution directory
      // must never leave it without an owning project: the worktree record it
      // then carries is an on-demand execution record that owns no navigation
      // row the user can open. A backend that reports no project ID is answered
      // with the workspace the session moved away from, which is that project.
      const isolated = !!binding.executionTarget && binding.executionTarget.kind !== 'local';
      const owningProjectWorkspaceId = binding.projectWorkspaceId
        ?? session.projectWorkspaceId
        ?? session.config.projectWorkspaceId
        ?? (isolated ? session.workspaceId ?? session.config.workspaceId : undefined);
      newSessions.set(sessionId, {
        ...session,
        workspacePath: binding.workspacePath,
        projectWorkspacePath: binding.projectWorkspacePath,
        workspaceId: binding.workspaceId ?? session.workspaceId,
        projectWorkspaceId: owningProjectWorkspaceId,
        config: {
          ...session.config,
          workspacePath: binding.workspacePath,
          projectWorkspacePath: binding.projectWorkspacePath,
          workspaceId: binding.workspaceId ?? session.config.workspaceId,
          projectWorkspaceId: owningProjectWorkspaceId,
          executionTarget: binding.executionTarget,
        },
        lastActiveAt: Date.now(),
      });

      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Bind an observer-only session to its immutable dispatch target.
   * This updates frontend state only; it must never create a local runtime
   * session or write the normal session store.
   */
  public updateSessionDispatchTarget(
    sessionId: string,
    binding: {
      targetRequest: NonNullable<SessionConfig['dispatchTargetRequest']>;
      target: NonNullable<SessionConfig['dispatchTarget']>;
      jobId: string;
      approvalPolicy: NonNullable<SessionConfig['dispatchApprovalPolicy']>;
      model?: string;
      reasoningPreset?: string;
      modelCatalog?: SessionConfig['dispatchModelCatalog'];
      availableModels?: string[];
      defaultModel?: string;
      state?: NonNullable<SessionConfig['dispatchJobState']>;
      cursor?: number;
      /**
       * Observer recovery may deliberately resume from a transcript cache that
       * trails the renderer cursor persisted before shutdown. Only that paired
       * cache/replay path may move the projection cursor backwards.
       */
      cursorReset?: boolean;
      sourceWorkspacePath?: string;
      sourceWorkspaceId?: string;
    },
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const currentTarget = session.config.dispatchTarget;
      if (
        currentTarget &&
        currentTarget.kind !== 'local' &&
        !sameDispatchTargetIdentity(currentTarget, binding.target)
      ) {
        log.warn('Ignoring dispatch target mutation for an existing observer session', {
          sessionId,
          currentTarget,
          requestedTarget: binding.target,
        });
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      const sourceWorkspacePath = binding.sourceWorkspacePath?.trim() || undefined;
      const sourceWorkspaceId = binding.sourceWorkspaceId?.trim() || undefined;
      newSessions.set(sessionId, {
        ...session,
        // Observer projections are reconstructed from the target event log,
        // never from the local session-history API. Reclassifying a startup
        // metadata row here prevents a later click from hydrating empty local
        // history over a dispatch transcript restored by the observer.
        isHistorical: false,
        historyState: 'ready',
        contextRestoreState: 'ready',
        isPartial: false,
        loadedTurnCount: canonicalSessionTurns(session).length,
        totalTurnCount: projectedSessionTurnCount(session),
        workspacePath: sourceWorkspacePath ?? session.workspacePath,
        projectWorkspacePath:
          sourceWorkspacePath ?? session.projectWorkspacePath,
        workspaceId: sourceWorkspaceId ?? session.workspaceId,
        config: {
          ...session.config,
          workspacePath:
            sourceWorkspacePath ?? session.config.workspacePath,
          projectWorkspacePath:
            sourceWorkspacePath ?? session.config.projectWorkspacePath,
          workspaceId: sourceWorkspaceId ?? session.config.workspaceId,
          dispatchTargetRequest: binding.targetRequest,
          dispatchTarget: binding.target,
          dispatchJobId: binding.jobId,
          dispatchApprovalPolicy: binding.approvalPolicy,
          dispatchModel: binding.model ?? session.config.dispatchModel,
          dispatchReasoningPreset:
            binding.reasoningPreset ?? session.config.dispatchReasoningPreset,
          dispatchModelCatalog:
            binding.modelCatalog ?? session.config.dispatchModelCatalog,
          dispatchAvailableModels:
            binding.availableModels ?? session.config.dispatchAvailableModels,
          dispatchDefaultModel:
            binding.defaultModel ?? session.config.dispatchDefaultModel,
          dispatchJobState: binding.state ?? session.config.dispatchJobState ?? 'queued',
          dispatchCursor: binding.cursorReset
            ? Math.max(0, binding.cursor ?? 0)
            : Math.max(0, binding.cursor ?? session.config.dispatchCursor ?? 0),
        },
        lastActiveAt: Date.now(),
      });
      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Restore an observer projection's transcript from the controller's UI cache.
   *
   * Frontend state only, exactly like {@link updateSessionDispatchTarget}: the
   * target CLI still owns the durable session, so this must not create a local
   * runtime session or write the normal session store.
   *
   * The turns and the cursor are cached together, so the cursor may only be
   * adopted when this call reports success. Refuses to hydrate a session that
   * already has turns — replacing live content with a stale cache would drop
   * whatever the observer projected in the meantime.
   */
  public hydrateDispatchTranscript(
    sessionId: string,
    turns: DialogTurn[],
  ): boolean {
    if (turns.length === 0) return false;
    let hydrated = false;

    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (
        !session ||
        !isProjectedSessionEmpty(session) ||
        !session.config.dispatchTarget ||
        session.config.dispatchTarget.kind === 'local'
      ) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        isHistorical: false,
        historyState: 'ready',
        contextRestoreState: 'ready',
        isPartial: false,
        loadedTurnCount: turns.length,
        totalTurnCount: turns.length,
        dialogTurns: [...turns].sort(compareDialogTurnOrder),
      });
      hydrated = true;
      return { ...prev, sessions: newSessions };
    });

    return hydrated;
  }

  /**
   * Commit a target-side status snapshot only when it still follows the cursor
   * that was polled. The observer applies all events first, then calls this
   * method; a stale response therefore cannot jump the durable cursor forward.
   */
  public applyDispatchSnapshot(
    sessionId: string,
    snapshot: {
      jobId: string;
      state: NonNullable<SessionConfig['dispatchJobState']>;
      cursor: number;
      lastError?: string;
      expectedCursor?: number;
      cursorReset?: boolean;
      /**
       * True only after the observer receives an empty terminal page at the
       * same cursor. Earlier terminal pages may still have projected events.
       */
      terminalDrained?: boolean;
    },
  ): DispatchSnapshotApplyResult {
    let unreadCompletion: Session['hasUnreadCompletion'];
    let result: DispatchSnapshotApplyResult = {
      applied: false,
      cursor: this.state.sessions.get(sessionId)?.config.dispatchCursor ?? 0,
    };

    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (
        !session ||
        session.config.dispatchJobId !== snapshot.jobId ||
        !session.config.dispatchTarget ||
        session.config.dispatchTarget.kind === 'local'
      ) {
        return prev;
      }
      const currentCursor = session.config.dispatchCursor ?? 0;
      if (
        (!snapshot.cursorReset && snapshot.cursor < currentCursor) ||
        (
          snapshot.expectedCursor !== undefined &&
          snapshot.expectedCursor !== currentCursor
        )
      ) {
        result = { applied: false, cursor: currentCursor };
        return prev;
      }

      const effectiveState = isDispatchJobTerminal(session.config.dispatchJobState)
        ? session.config.dispatchJobState!
        : snapshot.state;
      const terminal = isDispatchJobTerminal(effectiveState);
      const settledAt = Date.now();
      const terminalTurnStatus = snapshot.terminalDrained
        ? dispatchTerminalTurnStatus(effectiveState)
        : null;
      let dialogTurns = session.dialogTurns;
      const lastTurn = dialogTurns[dialogTurns.length - 1];
      if (terminalTurnStatus && (session.config.dispatchJobState !== effectiveState
        || (lastTurn && lastTurn.status !== terminalTurnStatus))) {
        unreadCompletion = terminalTurnStatus === 'completed' ? 'completed'
          : terminalTurnStatus === 'error' ? 'error' : 'interrupted';
      }
      if (terminalTurnStatus && lastTurn) {
        const settledTurn = settleDialogTurnToTerminalStatus(
          lastTurn,
          terminalTurnStatus,
          settledAt,
          terminalTurnStatus === 'error'
            ? snapshot.lastError || session.error || 'Dispatched task failed'
            : undefined,
          {
            // A cached optimistic turn has no executor-owned terminal event.
            // A previous job snapshot can have settled it while its follow-up
            // was being submitted; the current target outcome must repair it.
            preserveTerminalOutcome: optimisticTurnAdoptionKey(lastTurn) !== snapshot.jobId,
          },
        );
        if (settledTurn !== lastTurn) {
          dialogTurns = [...dialogTurns.slice(0, -1), settledTurn];
        }
      }
      const terminalError = effectiveState === 'failed'
        ? snapshot.lastError || session.error || 'Dispatched task failed'
        : session.error;
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        dialogTurns,
        error: terminalError,
        hasUnreadCompletion: unreadCompletion ?? session.hasUnreadCompletion,
        lastActiveAt: settledAt,
        lastFinishedAt: terminal
          ? session.lastFinishedAt ?? settledAt
          : session.lastFinishedAt,
        config: {
          ...session.config,
          dispatchJobState: effectiveState,
          dispatchCursor: snapshot.cursor,
          dispatchLastError:
            snapshot.lastError ?? session.config.dispatchLastError,
        },
      });
      result = { applied: true, cursor: snapshot.cursor };
      return { ...prev, sessions: newSessions };
    });

    if (unreadCompletion) this.onPersistUnreadCompletion?.(sessionId, unreadCompletion);
    return result;
  }

  /**
   * Record an empty session's desired isolation state without touching Git.
   * MessageModule materializes this preference only after the user submits the
   * first prompt.
   */
  public setSessionWorktreeIsolationRequested(
    sessionId: string,
    requested: boolean | undefined,
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const newSessions = new Map(prev.sessions);
      const config = { ...session.config };
      if (requested === undefined) {
        delete config.worktreeIsolationRequested;
      } else {
        config.worktreeIsolationRequested = requested;
      }
      newSessions.set(sessionId, {
        ...session,
        config,
        lastActiveAt: Date.now(),
      });
      return { ...prev, sessions: newSessions };
    });
  }

  public updateSessionFocusedReviewDisplayLabel(
    sessionId: string,
    focusedReviewDisplayLabel: Session['focusedReviewDisplayLabel'],
  ): void {
    if (!focusedReviewDisplayLabel) return;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || session.focusedReviewDisplayLabel === focusedReviewDisplayLabel) return prev;

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, { ...session, focusedReviewDisplayLabel });
      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Update session relationship metadata (parent/child grouping, kind, etc.).
   * This is UI-only and does not affect backend behavior directly.
   */
  public updateSessionRelationship(
    sessionId: string,
    updates: {
      parentSessionId?: string;
      sessionKind?: SessionKind;
      parentToolCallId?: string;
      subagentType?: string;
      continuationPolicy?: Session['continuationPolicy'];
    }
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const relationship = normalizeSessionRelationship({
        sessionKind: updates.sessionKind ?? session.sessionKind,
        parentSessionId: updates.parentSessionId ?? session.parentSessionId,
        btwOrigin: session.btwOrigin,
        parentToolCallId:
          updates.parentToolCallId !== undefined
            ? updates.parentToolCallId
            : session.parentToolCallId,
        subagentType:
          updates.subagentType !== undefined
            ? updates.subagentType
            : session.subagentType,
        continuationPolicy: updates.continuationPolicy ?? session.continuationPolicy,
      });
      const next: Session = {
        ...session,
        parentSessionId: relationship.parentSessionId,
        sessionKind: relationship.sessionKind,
        parentToolCallId: relationship.parentToolCallId,
        subagentType: relationship.subagentType,
        continuationPolicy: relationship.continuationPolicy,
        btwOrigin: relationship.btwOrigin,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, next);

      return { ...prev, sessions: newSessions };
    });
  }

  public updateSessionBtwOrigin(
    sessionId: string,
    origin: Session['btwOrigin'],
    sessionKind: SessionKind = 'btw'
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const relationship = normalizeSessionRelationship({
        sessionKind,
        parentSessionId: origin?.parentSessionId ?? session.parentSessionId,
        btwOrigin: { ...(session.btwOrigin || {}), ...(origin || {}) },
      });
      const next: Session = {
        ...session,
        parentSessionId: relationship.parentSessionId,
        sessionKind: relationship.sessionKind,
        btwOrigin: relationship.btwOrigin,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, next);
      return { ...prev, sessions: newSessions };
    });
  }

  public addBtwThreadMarker(
    parentSessionId: string,
    marker: {
      requestId: string;
      childSessionId: string;
      title: string;
      status: 'running' | 'done' | 'error';
      createdAt: number;
      parentDialogTurnId?: string;
      parentTurnIndex?: number;
      error?: string;
    }
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(parentSessionId);
      if (!session) return prev;

      const existing = session.btwThreads || [];
      if (existing.some(t => t.requestId === marker.requestId)) {
        return prev;
      }

      const nextSession: Session = {
        ...session,
        btwThreads: [marker, ...existing].slice(0, 20),
        lastActiveAt: Date.now(),
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(parentSessionId, nextSession);
      return { ...prev, sessions: newSessions };
    });
  }

  public updateBtwThreadMarker(
    parentSessionId: string,
    requestId: string,
    updates: Partial<{
      status: 'running' | 'done' | 'error';
      error?: string;
      title: string;
    }>
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(parentSessionId);
      if (!session) return prev;

      const existing = session.btwThreads || [];
      if (existing.length === 0) return prev;

      const nextThreads = existing.map(t => {
        if (t.requestId !== requestId) return t;
        return { ...t, ...updates };
      });

      const newSessions = new Map(prev.sessions);
      newSessions.set(parentSessionId, { ...session, btwThreads: nextThreads });
      return { ...prev, sessions: newSessions };
    });
  }

  public removeBtwThreadMarker(parentSessionId: string, requestId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(parentSessionId);
      if (!session) return prev;
      const existing = session.btwThreads || [];
      const nextThreads = existing.filter(t => t.requestId !== requestId);
      const newSessions = new Map(prev.sessions);
      newSessions.set(parentSessionId, { ...session, btwThreads: nextThreads });
      return { ...prev, sessions: newSessions };
    });
  }

  /**
   * Move session to front by updating createdAt timestamp
   */
  public moveSessionToFront(sessionId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const updatedSession = {
        ...session,
        createdAt: Date.now(),
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public async deleteSession(sessionId: string, options?: RemoveSessionOptions): Promise<void> {
    const scope = getActiveSurfaceScope();
    const sessionIdsToDelete = this.getCascadeSessionIds(sessionId);
    if (sessionIdsToDelete.length === 0) {
      return;
    }
    const pendingOptions = this.pendingRemoveSessionOptions;
    if (options) pendingOptions.set(sessionId, options);
    try {
      // Children are ordered before their owner. A failed child must keep its
      // parent, and a rejected mutation must keep the session and its drafts.
      for (const id of sessionIdsToDelete) {
        scope.assertCurrent('delete session');
        const sess = this.state.sessions.get(id);
        if (sess?.draft?.phase !== 'editing') {
          // Session storage is resolved by workspace ID, so a session whose
          // workspace directory is gone must still reach the backend. Pre-ID
          // sessions fail loudly in sessionHistoryWorkspaceId.
          const workspaceId = this.sessionHistoryWorkspaceId(id);
          try {
            await agentAPI.deleteSession(id, workspaceId);
          } catch (error) {
            scope.assertCurrent('verify session deletion');
            // A host deletion event may have confirmed the result before its
            // RPC acknowledgement was lost. Otherwise only an authoritative
            // read can settle an unknown outcome; never replay the mutation.
            if (this.state.sessions.has(id)) {
              if (scope.surfaceId === 'local' || !isOutcomeUnknownError(error)) throw error;
              let confirmed = false;
              try {
                const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
                scope.assertCurrent('read session deletion outcome');
                confirmed = await sessionAPI.loadSessionMetadata(id, workspaceId) === null;
              } catch (readError) {
                log.warn('Could not verify peer session deletion', { sessionId: id, error: readError });
              }
              scope.assertCurrent('apply verified session deletion');
              if (!confirmed) throw error;
            }
          }
          scope.assertCurrent('complete session deletion');
        }
        stateMachineManager.delete(id);
        const removedIds = this.removeDeletedSession(id, id === sessionId ? options : undefined);
        // A host deletion event may already have removed the presentation.
        const confirmedIds = [...new Set([id, ...removedIds])];
        sessionComposerStore.getState().removeDrafts(confirmedIds);
        askUserQuestionDraftStore.getState().removeSessionDrafts(confirmedIds);
      }
    } finally {
      pendingOptions.delete(sessionId);
    }
  }

  /** Confirmed deletion retires detail tabs too, including suspended canvases. */
  public removeDeletedSession(sessionId: string, options?: RemoveSessionOptions): string[] {
    const removedIds = this.removeSession(sessionId, options);
    // A deletion event may arrive after the record was already removed.
    new Set([sessionId, ...removedIds]).forEach(id => {
      removeBtwSessionFromAgentCanvas(id);
      forgetAgentCanvasSession(id);
    });
    return removedIds;
  }

  public removeSession(sessionId: string, options?: RemoveSessionOptions): string[] {
    const removedSessionIds = this.getCascadeSessionIds(sessionId);
    if (removedSessionIds.length === 0) {
      this.pendingRemoveSessionOptions.delete(sessionId);
      return [];
    }
    const resolvedOptions = options ?? this.pendingRemoveSessionOptions.get(sessionId);
    this.pendingRemoveSessionOptions.delete(sessionId);
    this.clearRemovedSessionHistoryState(removedSessionIds, 'session-removed');
    useBackgroundSubagentActivityStore.getState().removeSessions(removedSessionIds);

    this.setState(prev => {
      const removedSessionIdSet = new Set(removedSessionIds);
      const newSessions = new Map(prev.sessions);
      const removedSessions = removedSessionIds
        .map(id => prev.sessions.get(id))
        .filter((session): session is Session => Boolean(session));

      removedSessionIds.forEach(id => {
        newSessions.delete(id);
      });

      removedSessions.forEach(session => {
        const parentSessionId = session.btwOrigin?.parentSessionId ?? session.parentSessionId;
        if (!parentSessionId || removedSessionIdSet.has(parentSessionId)) {
          return;
        }

        const parentSession = newSessions.get(parentSessionId);
        if (!parentSession?.btwThreads?.length) {
          return;
        }

        const requestId = session.btwOrigin?.requestId;
        const nextThreads = parentSession.btwThreads.filter(thread => {
          if (thread.childSessionId === session.sessionId) {
            return false;
          }

          if (requestId && thread.requestId === requestId) {
            return false;
          }

          return true;
        });

        if (nextThreads.length !== parentSession.btwThreads.length) {
          newSessions.set(parentSessionId, {
            ...parentSession,
            btwThreads: nextThreads,
          });
        }
      });

      let newActiveSessionId = prev.activeSessionId;
      if (prev.activeSessionId && removedSessionIdSet.has(prev.activeSessionId)) {
        if (resolvedOptions && 'nextActiveSessionId' in resolvedOptions) {
          newActiveSessionId = resolvedOptions.nextActiveSessionId ?? null;
        } else {
          newActiveSessionId = Array.from(newSessions.values())
            .find(session => !isInternalNavigationSession(session))?.sessionId ?? null;
        }
      }

      return {
        ...prev,
        sessions: newSessions,
        activeSessionId: newActiveSessionId
      };
    });

    return removedSessionIds;
  }

  public clearSession(sessionId?: string): void {
    const targetSessionId = sessionId || this.state.activeSessionId;
    if (!targetSessionId) return;

    this.setState(prev => {
      const session = prev.sessions.get(targetSessionId);
      if (!session) return prev;

      const clearedSession = {
        ...session,
        dialogTurns: [],
        error: null,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(targetSessionId, clearedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Remove sessions bound to a workspace using stable id + host/path scope (never path-only).
   */
  public removeSessionsForWorkspace(
    workspace: Pick<WorkspaceInfo, 'id' | 'rootPath' | 'connectionId' | 'sshHost'>
  ): string[] {
    const removedSessionIds = Array.from(this.state.sessions.values())
      .filter(session => sessionMatchesWorkspace(session, workspace))
      .map(session => session.sessionId);

    return this.removeSessionsByIds(removedSessionIds);
  }

  public async cancelRunningSessionsForWorkspace(
    workspace: Pick<WorkspaceInfo, 'id' | 'rootPath' | 'connectionId' | 'sshHost'>
  ): Promise<string[]> {
    const scope = getActiveSurfaceScope();
    const runningSessions = Array.from(this.state.sessions.values())
      .filter(session => sessionMatchesWorkspace(session, workspace))
      .filter(session => {
        if (isNonLocalDispatchTarget(session.config.dispatchTarget)) {
          // Closing the source workspace must not stop a detached target job.
          // Only the explicit task Stop action owns dispatch cancellation.
          return false;
        }
        const lastTurn = session.dialogTurns[session.dialogTurns.length - 1];
        return Boolean(
          lastTurn &&
          !['completed', 'cancelled', 'error'].includes(lastTurn.status)
        );
      });
    const runningSessionIds = runningSessions.map(session => session.sessionId);

    if (runningSessionIds.length === 0) {
      return [];
    }

    await Promise.allSettled(
      runningSessions.map(async session => {
        const sessionId = session.sessionId;
        try {
          await agentAPI.cancelSession(sessionId);
        } catch (error) {
          log.warn('Failed to cancel running session before closing workspace', {
            sessionId,
            workspaceId: workspace.id,
            error,
          });
        } finally {
          if (scope.isCurrent()) this.cancelSessionTask(sessionId);
        }
      })
    );

    scope.assertCurrent('cancel workspace sessions');
    return runningSessionIds;
  }

  private removeSessionsByIds(removedSessionIds: string[]): string[] {

    if (removedSessionIds.length === 0) {
      return [];
    }
    this.clearRemovedSessionHistoryState(removedSessionIds, 'sessions-removed');

    const removedSessionIdSet = new Set(removedSessionIds);

    this.setState(prev => {
      const newSessions = new Map(prev.sessions);
      removedSessionIdSet.forEach(sessionId => {
        newSessions.delete(sessionId);
      });

      return {
        ...prev,
        sessions: newSessions,
        activeSessionId:
          prev.activeSessionId && removedSessionIdSet.has(prev.activeSessionId)
            ? null
            : prev.activeSessionId
      };
    });

    return removedSessionIds;
  }

  /**
   * Detach from the rendered surface without discarding it.
   *
   * A switch is a view change, not a teardown: this device's container stays, so
   * returning to it shows its sessions immediately and reconciliation repairs
   * them instead of reloading from nothing. Only its metadata dedup entries are
   * dropped, so the next activation re-reads the list rather than adopting a
   * request that raced the switch.
   *
   * Returns no session ids on purpose — nothing was removed, and callers must
   * not tear down state machines for sessions that still exist on their device.
   */
  public prepareForSurfaceSwitch(): string[] {
    this.detachedSurfaceGeneration = this.getSurfaceGeneration() + 1;
    this.forgetSurfaceMetadataRequests(getActiveSurfaceId());
    return [];
  }

  /**
   * Forget a device entirely: its sessions, caches and negotiated capabilities.
   * For a device that is gone (attachment dropped for good), never for a switch.
   */
  public discardSurfaceState(surfaceId: DeviceSurfaceId): string[] {
    const container = this.surfaceContainers.get(surfaceId);
    const removedSessionIds = container
      ? Array.from(container.state.sessions.keys())
      : [];
    for (const subscription of container?.relaySessionHistory.values() ?? []) subscription.close();
    container?.relaySessionHistory.clear();
    this.surfaceContainers.delete(surfaceId);
    for (const id of removedSessionIds) this.persistedHistoryTurnIds.delete(surfaceScopedKey(surfaceId, id));
    for (const [id, resident] of this.historyResidency) {
      if (surfaceOfScopedKey(id) !== surfaceId) continue;
      resourceBudget.delete(resident.key);
      this.historyResidency.delete(id);
      this.persistedHistoryTurnIds.delete(id);
    }
    sessionComposerStore.getState().removeSurfaceDrafts(surfaceId);
    askUserQuestionDraftStore.getState().removeSurfaceDrafts(surfaceId);
    this.forgetSurfaceMetadataRequests(surfaceId);

    for (const [requestKey, request] of this.fullHistoryHydrationRequests) {
      if (request.surfaceId !== surfaceId) {
        continue;
      }
      request.cancel?.();
      this.fullHistoryHydrationRequests.delete(requestKey);
    }
    for (const [requestKey, protection] of this.sessionTurnWindowProtections) {
      if (protection.surfaceId === surfaceId) {
        this.sessionTurnWindowProtections.delete(requestKey);
      }
    }
    for (const requestKey of this.sessionTurnWindowRequests.keys()) {
      if (surfaceOfScopedKey(requestKey) === surfaceId) {
        this.sessionTurnWindowRequests.delete(requestKey);
      }
    }
    for (const supportKey of this.unsupportedRestoreCommands) {
      if (surfaceOfScopedKey(supportKey) === surfaceId) {
        this.unsupportedRestoreCommands.delete(supportKey);
      }
    }

    if (surfaceId === getActiveSurfaceId()) {
      this.unreadRevision += 1;
      this.navStatusRevision += 1;
      this.notifyListeners();
    }
    this.notifySurfaceSessions(surfaceId, 'discarded');
    return removedSessionIds;
  }

  private forgetSurfaceMetadataRequests(surfaceId: DeviceSurfaceId): void {
    for (const [requestKey, request] of this.metadataListRequests) {
      if (surfaceOfScopedKey(requestKey) !== surfaceId) {
        continue;
      }
      if (request.cleanupTimer) {
        clearTimeout(request.cleanupTimer);
      }
      this.metadataListRequests.delete(requestKey);
    }
    for (const [requestKey, request] of this.metadataPageRequests) {
      if (surfaceOfScopedKey(requestKey) !== surfaceId) {
        continue;
      }
      if (request.cleanupTimer) {
        clearTimeout(request.cleanupTimer);
      }
      this.metadataPageRequests.delete(requestKey);
    }
    for (const requestKey of this.loadedMetadataWorkspaces) {
      if (surfaceOfScopedKey(requestKey) === surfaceId) {
        this.loadedMetadataWorkspaces.delete(requestKey);
      }
    }
  }

  /**
   * Activation epochs, not store wipes. Callers compare this across an await to
   * decide whether what they read back still belongs to the rendered surface, so
   * it must also move in the window between an announced switch and the
   * activation that follows it.
   */
  public getSurfaceGeneration(): number {
    return Math.max(this.detachedSurfaceGeneration, getActiveSurfaceScope().epoch);
  }

  public getActiveSession(): Session | null {
    if (!this.state.activeSessionId) {
      return null;
    }
    return this.state.sessions.get(this.state.activeSessionId) || null;
  }

  public addDialogTurn(sessionId: string, dialogTurn: DialogTurn): void {
    let appendedTurn = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      if (session.dialogTurns.some(turn => turn.id === dialogTurn.id)) {
        return prev;
      }

      const updatedDialogTurns = [...session.dialogTurns, dialogTurn];
      const link = dialogTurn.userMessage.metadata?.sessionRelationship;
      const childRelationship = link?.kind === 'subagent' ? normalizeSessionRelationship({
        sessionKind: 'subagent', subagentType: link.subagentType ?? session.subagentType,
        parentToolCallId: link.parentToolCallId ?? session.parentToolCallId,
        btwOrigin: {
          ...session.btwOrigin,
          parentSessionId: link.parentSessionId ?? session.parentSessionId,
          parentDialogTurnId: link.parentDialogTurnId ?? session.btwOrigin?.parentDialogTurnId,
        },
        continuationPolicy: session.continuationPolicy,
      }) : undefined;
      const updatedCanonicalTurnCount = canonicalSessionTurns({
        dialogTurns: updatedDialogTurns,
      }).length;
      const storageTurnIndex = resolveStorageTurnIndex(session, dialogTurn);
      const catalog = session.turnCatalog?.sessionId === sessionId
        ? session.turnCatalog
        : undefined;
      const catalogAlreadyCountsTurn = catalog?.entries.some(entry =>
        entry.turnId === dialogTurn.id
        || (
          storageTurnIndex !== undefined
          && entry.storageTurnIndex === storageTurnIndex
        )
      ) === true;
      const previousTotalTurnCount = projectedSessionTurnCount(session);
      const updatedSession = {
        ...session,
        ...childRelationship,
        dialogTurns: updatedDialogTurns,
        loadedTurnCount: updatedCanonicalTurnCount,
        totalTurnCount: Math.max(
          updatedCanonicalTurnCount,
          previousTotalTurnCount + (catalogAlreadyCountsTurn ? 0 : 1),
        ),
        lastUserDialogMode: this.deriveLastUserDialogMode(updatedDialogTurns),
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);
      appendedTurn = true;

      return {
        ...prev,
        sessions: newSessions
      };
    });
    const updatedSession = this.state.sessions.get(sessionId);
    if (appendedTurn && updatedSession) {
      const catalog = updatedSession.turnCatalog?.sessionId === sessionId
        ? updatedSession.turnCatalog
        : undefined;
      const storageTurnIndex = resolveStorageTurnIndex(updatedSession, dialogTurn);
      const hasCatalogIdentity = catalog?.entries.some(entry => entry.turnId === dialogTurn.id
        || (!entry.turnId && storageTurnIndex !== undefined && entry.storageTurnIndex === storageTurnIndex)) === true;
      const historyUnresolved = updatedSession.historyState === 'metadata-only'
        || updatedSession.historyState === 'hydrating'
        || (updatedSession.isHistorical === true && updatedSession.isPartial !== true);
      // Keep the live Turn in canonical state while lazy history is unknown.
      // A local fallback ordinal is for presentation, not a global cache key.
      if (historyUnresolved && !hasCatalogIdentity) return;
      const identity = resolveDialogTurnIdentity(updatedSession, dialogTurn);
      if (!identity) {
        return;
      }
      this.cacheSessionLoadedTurnRange(sessionId, {
        startOrdinal: identity.ordinal,
        endOrdinalExclusive: identity.ordinal + 1,
        turns: [dialogTurn],
        lastAccessedAt: Date.now(),
        source: 'live',
      }, catalog ?? null);
    }
  }

  public deleteDialogTurn(sessionId: string, dialogTurnId: string): void {
    let deletedTurn: DialogTurn | undefined;
    let deletedOrdinal: number | undefined;
    let shiftLaterOrdinals = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      deletedTurn = session.dialogTurns.find(turn => turn.id === dialogTurnId);
      if (!deletedTurn) return prev;
      deletedOrdinal = resolveDialogTurnIdentity(session, deletedTurn)?.ordinal;
      const updatedDialogTurns = session.dialogTurns.filter(turn => turn.id !== dialogTurnId);
      const catalogCountsDeletedTurn = resolveStorageTurnIndex(session, deletedTurn) !== undefined;
      const countedOptimisticTurn = !catalogCountsDeletedTurn
        && !isProvisionalUsageReportTurn(deletedTurn);
      shiftLaterOrdinals = countedOptimisticTurn;
      const nextCanonicalTurnCount = canonicalSessionTurns({ dialogTurns: updatedDialogTurns }).length;
      const currentTokenUsage = currentTokenUsageAfterSourceRemoval(
        session,
        updatedDialogTurns,
        session.currentTokenUsage?.turnId === dialogTurnId,
      );

      const updatedSession = {
        ...session,
        dialogTurns: updatedDialogTurns,
        currentTokenUsage,
        loadedTurnCount: nextCanonicalTurnCount,
        totalTurnCount: countedOptimisticTurn
          ? Math.max(nextCanonicalTurnCount, projectedSessionTurnCount(session) - 1)
          : session.totalTurnCount,
        lastUserDialogMode: this.deriveLastUserDialogMode(updatedDialogTurns),
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
    const view = this.sessionHistoryViews.get(sessionId);
    if (view && deletedTurn && deletedOrdinal !== undefined) {
      const retainedRanges: LoadedTurnRange[] = [];
      for (const range of view.loadedRanges) {
        let groupStartOrdinal: number | undefined;
        let groupTurns: DialogTurn[] = [];
        const flushGroup = () => {
          if (groupStartOrdinal === undefined || groupTurns.length === 0) {
            return;
          }
          retainedRanges.push({
            ...range,
            startOrdinal: groupStartOrdinal,
            endOrdinalExclusive: groupStartOrdinal + groupTurns.length,
            turns: groupTurns,
          });
          groupStartOrdinal = undefined;
          groupTurns = [];
        };

        range.turns.forEach((turn, localIndex) => {
          if (turn.id === dialogTurnId) {
            flushGroup();
            return;
          }
          const ordinal = range.startOrdinal + localIndex;
          const nextOrdinal = shiftLaterOrdinals && ordinal > deletedOrdinal!
            ? ordinal - 1
            : ordinal;
          if (
            groupStartOrdinal !== undefined
            && nextOrdinal !== groupStartOrdinal + groupTurns.length
          ) {
            flushGroup();
          }
          groupStartOrdinal ??= nextOrdinal;
          groupTurns.push(turn);
        });
        flushGroup();
      }
      view.loadedRanges = retainedRanges;

      if (shiftLaterOrdinals) {
        const accessTimes = this.sessionHistoryTurnAccessTimes.get(sessionId);
        if (accessTimes) {
          const shiftedAccessTimes = new Map<number, number>();
          for (const [ordinal, accessedAt] of accessTimes) {
            if (ordinal === deletedOrdinal) {
              continue;
            }
            shiftedAccessTimes.set(
              ordinal > deletedOrdinal ? ordinal - 1 : ordinal,
              accessedAt,
            );
          }
          if (shiftedAccessTimes.size > 0) {
            this.sessionHistoryTurnAccessTimes.set(sessionId, shiftedAccessTimes);
          } else {
            this.sessionHistoryTurnAccessTimes.delete(sessionId);
          }
        }
        if (view.pendingTargetOrdinal !== null && view.pendingTargetOrdinal > deletedOrdinal) {
          view.pendingTargetOrdinal -= 1;
        }
        if (view.activeRange) {
          const startOrdinal = view.activeRange.startOrdinal > deletedOrdinal
            ? view.activeRange.startOrdinal - 1
            : view.activeRange.startOrdinal;
          const endOrdinalExclusive = view.activeRange.endOrdinalExclusive > deletedOrdinal
            ? view.activeRange.endOrdinalExclusive - 1
            : view.activeRange.endOrdinalExclusive;
          view.activeRange = endOrdinalExclusive > startOrdinal
            ? { ...view.activeRange, startOrdinal, endOrdinalExclusive }
            : null;
        }
      }
    }
    if (deletedTurn && !isProvisionalUsageReportTurn(deletedTurn)) {
      this.seedSessionHistoryLoadedRanges(sessionId, 'live');
    }
  }

  /**
   * Remove a local optimistic turn whose submission was cancelled by a device
   * switch before any host accepted it. This deliberately addresses the owning
   * surface instead of the rendered one; otherwise a same-id session on the new
   * device is edited while the original stays permanently busy.
   */
  public abandonOptimisticDialogTurn(
    surfaceId: DeviceSurfaceId,
    sessionId: string,
    dialogTurnId: string,
  ): void {
    const container = this.surfaceContainers.get(surfaceId);
    const session = container?.state.sessions.get(sessionId);
    const deletedTurn = session?.dialogTurns.find(turn => turn.id === dialogTurnId);
    if (!container || !session || !deletedTurn) {
      return;
    }

    const dialogTurns = session.dialogTurns.filter(turn => turn.id !== dialogTurnId);
    const countedOptimisticTurn = resolveStorageTurnIndex(session, deletedTurn) === undefined
      && !isProvisionalUsageReportTurn(deletedTurn);
    const canonicalTurnCount = canonicalSessionTurns({ dialogTurns }).length;
    const sessions = new Map(container.state.sessions);
    sessions.set(sessionId, {
      ...session,
      dialogTurns,
      currentTokenUsage: currentTokenUsageAfterSourceRemoval(
        session,
        dialogTurns,
        session.currentTokenUsage?.turnId === dialogTurnId,
      ),
      loadedTurnCount: canonicalTurnCount,
      totalTurnCount: countedOptimisticTurn
        ? Math.max(canonicalTurnCount, projectedSessionTurnCount(session) - 1)
        : session.totalTurnCount,
      lastUserDialogMode: this.deriveLastUserDialogMode(dialogTurns),
      lastActiveAt: Date.now(),
    });
    container.state = { ...container.state, sessions };

    // The optimistic turn may have been included in a loaded-range projection.
    // Rebuild that derived cache when the device is rendered again rather than
    // retaining an ordinal that no longer exists.
    container.sessionHistoryViews.delete(sessionId);
    container.sessionHistoryTurnAccessTimes.delete(sessionId);
    container.deferredFullHistoryProjections.delete(sessionId);
    container.fullHistoryProjectionApplyRequests.delete(sessionId);

    if (surfaceId === getActiveSurfaceId()) {
      this.unreadRevision += 1;
      this.navStatusRevision += 1;
      this.notifyListeners();
    }
  }

  /**
   * Delete all dialog turns from turnIndex (inclusive)
   * Used for turn rollback: revert to before this turn and remove this turn and all subsequent history
   */
  public truncateDialogTurnsFrom(sessionId: string, turnIndex: number): void {

    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const clampedIndex = Math.max(0, Math.min(turnIndex, session.dialogTurns.length));
      const updatedDialogTurns = session.dialogTurns.slice(0, clampedIndex);
      const removedCurrentUsageSource = Boolean(
        session.currentTokenUsage?.turnId
        && session.dialogTurns.slice(clampedIndex).some(
          turn => turn.id === session.currentTokenUsage?.turnId,
        ),
      );
      const hasCompleteHistory = session.isPartial !== true;
      const historyView = this.sessionHistoryViews.get(sessionId);
      const currentCatalog = session.turnCatalog?.sessionId === sessionId
        ? session.turnCatalog
        : historyView?.catalog?.sessionId === sessionId
          ? historyView.catalog
          : undefined;
      const truncatedCatalog = hasCompleteHistory && currentCatalog
        ? truncateTurnCatalog(
          currentCatalog,
          clampedIndex,
          localTurnCatalogRevision(
            `${currentCatalog.revision}:rollback:${clampedIndex}:${Date.now()}`,
          ),
        )
        : undefined;
      const updatedSession = {
        ...session,
        dialogTurns: updatedDialogTurns,
        currentTokenUsage: currentTokenUsageAfterSourceRemoval(
          session,
          updatedDialogTurns,
          removedCurrentUsageSource,
        ),
        ...(hasCompleteHistory ? {
          loadedTurnCount: updatedDialogTurns.length,
          totalTurnCount: updatedDialogTurns.length,
          turnCatalog: truncatedCatalog,
        } : {}),
        lastUserDialogMode: this.deriveLastUserDialogMode(updatedDialogTurns),
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      if (hasCompleteHistory) {
        if (historyView) {
          historyView.navigationGeneration += 1;
          historyView.pendingTargetOrdinal = null;
          historyView.activeRange = null;
          historyView.catalog = truncatedCatalog ?? null;
          historyView.loadedRanges = historyView.loadedRanges.flatMap(range => {
            if (range.startOrdinal >= clampedIndex) {
              return [];
            }
            const endOrdinalExclusive = Math.min(range.endOrdinalExclusive, clampedIndex);
            return [{
              ...range,
              endOrdinalExclusive,
              turns: range.turns.slice(0, endOrdinalExclusive - range.startOrdinal),
            }];
          });
        }
        const accessTimes = this.sessionHistoryTurnAccessTimes.get(sessionId);
        if (accessTimes) {
          for (const ordinal of accessTimes.keys()) {
            if (ordinal >= clampedIndex) {
              accessTimes.delete(ordinal);
            }
          }
          if (accessTimes.size === 0) {
            this.sessionHistoryTurnAccessTimes.delete(sessionId);
          }
        }
        this.deferredFullHistoryProjections.delete(sessionId);
        this.fullHistoryProjectionApplyRequests.delete(sessionId);
      }

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public async loadRelaySessionHistory(sessionId: string): Promise<void> {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local') throw new Error('Local history is owned by the local runtime');
    if (!surface.state.sessions.has(sessionId)) throw new Error('Relay session shell is not loaded');
    // The host rejects a reserved ID, and that rejection would falsely mark an
    // empty composer session as a failed history restore. It has no history yet.
    if (isUnmaterializedSessionDraft(surface.state.sessions.get(sessionId))) return;
    let history = surface.relaySessionHistory.get(sessionId);
    if (!history) {
      this.rebaseRelaySessionReplica(sessionId);
      history = new RelaySessionHistory(sessionId,
        record => this.applyRelaySessionRecord(record),
        ready => {
          if (ready.live !== true) this.finishRelaySessionResync(sessionId);
          this.setState(previous => {
            const session = previous.sessions.get(sessionId);
            if (!session) return previous;
            const sessions = new Map(previous.sessions);
            sessions.set(sessionId, { ...session, historyState: 'ready', isHistorical: false,
              // This surface owns presentation only. Execution-context loading
              // remains on the runtime when it accepts the next command.
              contextRestoreState: 'ready',
              isPartial: ready.hasMore, loadedTurnCount: session.dialogTurns.length });
            return { ...previous, sessions };
          });
          if (!ready.hasMore) this.refreshRelayTurnCatalog(sessionId);
        }, (error, options) => {
          if (options?.retrying) {
            log.warn('Relay session sync interrupted; retaining subscription for recovery', { sessionId, error });
            this.setSessionHistoryState(sessionId, 'failed');
            return;
          }
          log.error('Relay session history failed', { sessionId, error });
          this.setSessionHistoryState(sessionId, 'failed');
          // Retrying opens a fresh replay owner; a failed owner must not turn
          // the subsequent ready notification into a false successful page.
          if (surface.relaySessionHistory.get(sessionId) === history) {
            surface.relaySessionHistory.delete(sessionId);
            history?.close();
          }
        }, () => this.refreshRelayInteractionMailbox(sessionId),
        () => this.flushRelaySessionRecords(sessionId),
        () => this.beginRelaySessionResync(sessionId));
      history.setVisible(this.historyLeases.has(this.surfaceKey(sessionId)));
      surface.relaySessionHistory.set(sessionId, history);
    }
    try { await history.open(); }
    catch (error) {
      // A retired reader (closed by a re-read or resync) cannot fail its replacement.
      if (surface.relaySessionHistory.get(sessionId) === history) {
        surface.relaySessionHistory.delete(sessionId);
        if (surface === this.activeSurface) this.setSessionHistoryState(sessionId, 'failed');
      }
      throw error;
    }
  }

  /**
   * A new subscription reads the session from the host again. When the host's
   * previous stream expired while nothing was subscribed (switched away, slept,
   * failed open), it rebuilds the stream and stamps the snapshot with revisions
   * the replica already holds or exceeds, so a turn that finished meanwhile
   * would be rejected and keep running. The new subscription's records must
   * supersede what earlier subscriptions delivered. This is not a host resync:
   * held content, pending turns and rendered turns all stay.
   */
  private rebaseRelaySessionReplica(sessionId: string): void {
    this.activeSurface.relaySessionRecords.get(sessionId)?.rebaseRevisions();
  }

  /**
   * Re-read the session from the host when a controller fact can no longer be
   * trusted, e.g. a stop that the host acknowledged without settling anything.
   * The host projects a turn without a live executor as settled, so this is
   * the authoritative way back from a stale running state. A subscription still
   * waiting for its first page is already reading the host and is left alone.
   */
  public async reloadRelaySessionFromHost(sessionId: string): Promise<void> {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local' || !surface.state.sessions.has(sessionId)) return;
    const history = surface.relaySessionHistory.get(sessionId);
    if (history?.awaitingFirstPage()) return;
    if (history) {
      surface.relaySessionHistory.delete(sessionId);
      history.close();
    }
    await this.loadRelaySessionHistory(sessionId);
  }

  /**
   * Re-read the session from the host as a full resync, when the host may have
   * removed turns without tombstones reaching this controller (a rollback whose
   * reply was lost). The replay is reduced into a fresh replica and, at its
   * ready, rendered turns it does not contain are pruned, exactly as after a
   * host stream restart. Rendered turns stay until then.
   */
  public async resyncRelaySessionFromHost(sessionId: string): Promise<void> {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local' || !surface.state.sessions.has(sessionId)) return;
    // Even a reader still awaiting its first page may have read a snapshot
    // from before the mutation; it is replaced, not reused.
    const history = surface.relaySessionHistory.get(sessionId);
    if (history) {
      surface.relaySessionHistory.delete(sessionId);
      history.close();
    }
    this.beginRelaySessionResync(sessionId);
    await this.loadRelaySessionHistory(sessionId);
  }

  /**
   * Whether the rendered device's canonical records hold this turn. Only host
   * records enter the replica, so an optimistic controller turn never counts.
   */
  public relayHostHasTurn(sessionId: string, turnId: string): boolean {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local') return false;
    return surface.relaySessionRecords.get(sessionId)?.snapshot(turnId).turn != null;
  }

  private refreshRelayInteractionMailbox(sessionId: string): Promise<void> {
    const surface = this.activeSurface;
    surface.relayMailboxVersions.set(sessionId, (surface.relayMailboxVersions.get(sessionId) ?? 0) + 1);
    const existing = surface.relayMailboxReads.get(sessionId);
    if (existing) return existing;
    const scope = getActiveSurfaceScope();
    const read = (async () => {
      while (scope.isCurrent() && surface === this.activeSurface) {
        const mailboxVersion = surface.relayMailboxVersions.get(sessionId);
        const recordVersion = surface.relayRecordVersions.get(sessionId) ?? 0;
        const eventVersion = liveSessionInteractionStore.captureEventVersion(scope.surfaceId);
        const mailbox = await agentAPI.getSessionInteractionMailbox(sessionId);
        if (!scope.isCurrent() || surface !== this.activeSurface || !surface.state.sessions.has(sessionId) || mailbox.sessionId !== sessionId) return;
        if (mailboxVersion !== surface.relayMailboxVersions.get(sessionId)) continue;
        liveSessionInteractionStore.reconcilePermissionSnapshot(scope.surfaceId, sessionId, mailbox.permissions, eventVersion);
        // Canonical terminal facts fence an overlapping mailbox response. Do
        // not turn a busy token stream into repeated mailbox requests.
        if (recordVersion !== (surface.relayRecordVersions.get(sessionId) ?? 0)) {
          this.flushRelaySessionRecords(sessionId);
          const turns = surface.state.sessions.get(sessionId)?.dialogTurns ?? [];
          mailbox.userQuestions = { ...mailbox.userQuestions, questions: mailbox.userQuestions.questions.filter(question => {
            const turn = turns.find(value => value.id === question.dialogTurnId);
            const item = turns.flatMap(value => value.modelRounds.flatMap(round => round.items))
              .find(value => value.type === 'tool' && value.toolCall.id === question.toolId);
            return (!turn || !['completed', 'cancelled', 'error'].includes(turn.status))
              && (!item || item.type !== 'tool' || !['completed', 'failed', 'cancelled', 'error'].includes(item.status));
          }) };
        }
        surface.relayQuestionMailboxes.set(sessionId, mailbox.userQuestions);
        this.reconcilePendingUserQuestions(sessionId, mailbox.userQuestions);
        return;
      }
    })().finally(() => { surface.relayMailboxReads.delete(sessionId); });
    surface.relayMailboxReads.set(sessionId, read);
    return read;
  }

  public async loadOlderRelaySessionHistory(sessionId: string): Promise<boolean> {
    if (isUnmaterializedSessionDraft(this.state.sessions.get(sessionId))) return false;
    await this.loadRelaySessionHistory(sessionId);
    const history = this.activeSurface.relaySessionHistory.get(sessionId);
    if (!history) throw new Error('Relay session history is no longer active');
    return history.loadOlder();
  }

  private refreshRelayTurnCatalog(sessionId: string): void {
    const session = this.state.sessions.get(sessionId);
    if (!session || session.isPartial !== false) return;
    const turns = session.dialogTurns.filter(turn => !isProvisionalUsageReportTurn(turn));
    // Optimistic submissions have no storage index yet. Do not invent one or
    // confuse storage positions (which can contain gaps) with visible ordinals.
    if (turns.some(turn => turn.storageTurnIndex === undefined)) return;
    const entries = turns.map((turn, ordinal) => ({
      ordinal, storageTurnIndex: turn.storageTurnIndex!, turnId: turn.id,
      preview: turn.userMessage.content, previewTruncated: false,
    }));
    // The replica cannot reproduce the host's catalog revision, so mark it as
    // controller-local rather than letting it pass for a host token.
    const revision = localTurnCatalogRevision(`relay:${entries.map(entry => entry.turnId).join('|')}`);
    this.updateAuthoritativeSessionTurnCatalog(sessionId, {
      schemaVersion: 1, sessionId, revision, complete: true,
      totalTurnCount: entries.length, entries,
    });
    this.seedSessionHistoryLoadedRanges(sessionId);
  }

  /**
   * The host restarted this session's stream. Its replay carries fresh
   * revisions that an existing replica could reject as older, and no
   * tombstones for what the host dropped, so it is reduced into a new replica.
   * Rendered turns stay until the replay is ready, then only its turns remain.
   */
  private beginRelaySessionResync(sessionId: string): void {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local' || !surface.state.sessions.has(sessionId)) return;
    surface.relaySessionRecords.set(sessionId, new SessionRecordReplica(sessionId));
    surface.relayPendingRecordTurns.delete(sessionId);
    surface.relayResyncingSessions.add(sessionId);
  }

  private finishRelaySessionResync(sessionId: string): void {
    const surface = this.activeSurface;
    if (!surface.relayResyncingSessions.delete(sessionId)) return;
    const replica = surface.relaySessionRecords.get(sessionId);
    // Optimistic submissions have no storage index and are joined by their echo.
    // The ready handler then records whether older pages remain and rebuilds
    // the catalog only for a complete history.
    this.removeRelaySessionTurns(sessionId, turn => (
      turn.storageTurnIndex !== undefined && !replica?.snapshot(turn.id).turn
    ), false);
  }

  /**
   * A completed rollback on a device surface hides these turns on the host.
   * The host stream only reports that after it restarts, so the rendered copy
   * drops them now instead of offering a target the host no longer has.
   */
  public retireRelaySessionTurns(sessionId: string, turnIds: readonly string[]): void {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local' || turnIds.length === 0) return;
    let replica = surface.relaySessionRecords.get(sessionId);
    if (!replica) {
      replica = new SessionRecordReplica(sessionId);
      surface.relaySessionRecords.set(sessionId, replica);
    }
    replica.retireTurns(turnIds);
    const retired = new Set(turnIds);
    const pending = surface.relayPendingRecordTurns.get(sessionId);
    if (pending) {
      retired.forEach(turnId => pending.delete(turnId));
      if (pending.size === 0) surface.relayPendingRecordTurns.delete(sessionId);
    }
    this.removeRelaySessionTurns(sessionId, turn => retired.has(turn.id), true);
  }

  private removeRelaySessionTurns(
    sessionId: string,
    remove: (turn: DialogTurn) => boolean,
    refreshCatalog: boolean,
  ): void {
    const surface = this.activeSurface;
    const session = surface.state.sessions.get(sessionId);
    if (!session || !session.dialogTurns.some(remove)) return;
    this.setState(previous => {
      const current = previous.sessions.get(sessionId);
      if (!current) return previous;
      const dialogTurns = current.dialogTurns.filter(turn => !remove(turn));
      const sourceRemoved = Boolean(current.currentTokenUsage?.turnId)
        && !dialogTurns.some(turn => turn.id === current.currentTokenUsage?.turnId);
      const sessions = new Map(previous.sessions);
      sessions.set(sessionId, {
        ...current,
        dialogTurns,
        currentTokenUsage: currentTokenUsageAfterSourceRemoval(current, dialogTurns, sourceRemoved),
        loadedTurnCount: dialogTurns.length,
        totalTurnCount: current.isPartial === false ? dialogTurns.length : undefined,
        turnCatalog: undefined,
        lastUserDialogMode: this.deriveLastUserDialogMode(dialogTurns),
      });
      return { ...previous, sessions };
    });
    // Loaded ranges and the catalog index ordinals that no longer exist.
    surface.sessionHistoryViews.delete(sessionId);
    surface.sessionHistoryTurnAccessTimes.delete(sessionId);
    surface.deferredFullHistoryProjections.delete(sessionId);
    surface.fullHistoryProjectionApplyRequests.delete(sessionId);
    if (refreshCatalog) this.refreshRelayTurnCatalog(sessionId);
  }

  /**
   * Both realtime delivery and historical pages use the same record owner. This
   * reduces only; `RelaySessionHistory` owns when the result is rendered, and
   * true asks it to do so now: a rendered turn just reached a terminal status.
   */
  private applyRelaySessionRecord(record: SessionRecord): boolean {
    const surface = this.activeSurface;
    if (surface.surfaceId === 'local') throw new Error('Relay record cannot target the local runtime');
    if (!surface.state.sessions.has(record.sessionId)) throw new Error('Relay session shell is not loaded');
    let replica = surface.relaySessionRecords.get(record.sessionId);
    if (!replica) {
      replica = new SessionRecordReplica(record.sessionId);
      surface.relaySessionRecords.set(record.sessionId, replica);
    }
    const turnId = replica.ingest(record);
    surface.relayRecordVersions.set(record.sessionId, (surface.relayRecordVersions.get(record.sessionId) ?? 0) + 1);
    if (turnId === null) return false;
    const pending = surface.relayPendingRecordTurns.get(record.sessionId);
    if (pending) pending.add(turnId);
    else surface.relayPendingRecordTurns.set(record.sessionId, new Set([turnId]));
    // A replayed page is full of terminal records for turns not rendered yet;
    // only a running turn that finished has a reader waiting on this record.
    return !record.deleted && isTerminalRelayTurnStatus(normalizeLiveTurnStatus(record.turn.status))
      && !!surface.state.sessions.get(record.sessionId)?.dialogTurns
        .some(turn => turn.id === turnId && !isTerminalRelayTurnStatus(turn.status));
  }

  /** Direct events amend rendered turns, so they must follow the records received before them. */
  public settleRelaySessionRecords(sessionId: string): void {
    try { this.flushRelaySessionRecords(sessionId); }
    catch (error) { log.error('Relay session records could not be rendered', { sessionId, error }); }
  }

  /**
   * Render what the replica received since the last flush as one state update.
   * The replica already holds these revisions and will not report them again, so
   * a turn stays pending until it was rendered; one that cannot be converted does
   * not hold back the others and is retried by the next flush.
   */
  private flushRelaySessionRecords(sessionId: string): void {
    const surface = this.activeSurface;
    const pending = surface.relayPendingRecordTurns.get(sessionId);
    const replica = surface.relaySessionRecords.get(sessionId);
    if (!pending || !replica) return;
    // Closing the subscription of a removed session must not recreate its state.
    if (!surface.state.sessions.has(sessionId)) {
      surface.relayPendingRecordTurns.delete(sessionId);
      return;
    }
    const previousTurn = surface.state.sessions.get(sessionId)?.dialogTurns;
    // A submission can be painted before the runtime allocates its turn ID.
    // The stable user-message ID joins that optimistic row to its echo.
    const incoming = new Map<string, DialogTurn>();
    const settled = new Set<string>();
    const failed = new Map<string, unknown>();
    for (const turnId of pending) {
      try {
        const { turn } = replica.snapshot(turnId);
        const dialogTurn = turn && this.convertToDialogTurns([turn], { activeTurnId: turn.turnId })[0];
        if (dialogTurn) incoming.set(dialogTurn.userMessage.id, dialogTurn);
        settled.add(turnId);
      } catch (error) { failed.set(turnId, error); }
    }
    this.setState(previous => {
      const session = previous.sessions.get(sessionId);
      if (!session) return previous;
      const dialogTurns = session.dialogTurns.filter(turn => (
        !settled.has(turn.id) && !incoming.has(turn.userMessage.id)
      ));
      if (incoming.size > 0) {
        dialogTurns.push(...incoming.values());
        dialogTurns.sort((a, b) => a.storageTurnIndex !== undefined && b.storageTurnIndex !== undefined
          ? a.storageTurnIndex - b.storageTurnIndex : a.startTime - b.startTime);
      }
      const sessions = new Map(previous.sessions);
      sessions.set(sessionId, { ...session, dialogTurns });
      return { ...previous, sessions };
    });
    if (failed.size > 0) surface.relayPendingRecordTurns.set(sessionId, new Set(failed.keys()));
    else surface.relayPendingRecordTurns.delete(sessionId);
    // The host's record is the real Turn for a send from this window. Its user
    // message carries the host's ID, so DialogTurnStarted cannot match the
    // preview by message; the reserved turn ID is the join. A preview left
    // behind stays hidden only while the Turn exists, and would reappear as a
    // bare user message once a rollback retires it.
    const scope = getActiveSurfaceScope();
    incoming.forEach(turn => finishSubmittedMessagePreview(scope, sessionId, turn.id));
    const mailbox = surface.relayQuestionMailboxes.get(sessionId);
    if (mailbox) {
      const turns = this.state.sessions.get(sessionId)?.dialogTurns ?? [];
      const questions = mailbox.questions.filter(question => {
        const turn = turns.find(value => value.id === question.dialogTurnId);
        if (turn && ['completed', 'cancelled', 'error'].includes(turn.status)) return false;
        const item = turns.flatMap(value => value.modelRounds.flatMap(round => round.items))
          .find(value => value.type === 'tool' && value.toolCall.id === question.toolId);
        return !item || item.type !== 'tool' || !['completed', 'failed', 'cancelled', 'error'].includes(item.status);
      });
      const currentMailbox = { ...mailbox, questions };
      surface.relayQuestionMailboxes.set(sessionId, currentMailbox);
      this.reconcilePendingUserQuestions(sessionId, currentMailbox);
    }
    const currentTurns = this.state.sessions.get(sessionId)?.dialogTurns ?? [];
    if (previousTurn?.length !== currentTurns.length
      || previousTurn?.some((turn, index) => turn.id !== currentTurns[index]?.id
        || turn.storageTurnIndex !== currentTurns[index]?.storageTurnIndex)) {
      this.refreshRelayTurnCatalog(sessionId);
    }
    const latest = currentTurns.at(-1);
    const running = latest && !['completed', 'cancelled', 'error'].includes(latest.status);
    const round = latest?.modelRounds.at(-1);
    const pendingTools = running ? latest.modelRounds.flatMap(modelRound => modelRound.items)
      .filter((item): item is FlowToolItem => item.type === 'tool' && item.status === 'pending_confirmation')
      .map(item => item.toolCall.id) : [];
    stateMachineManager.getOrCreate(sessionId).acceptRuntimeStatus({
      state: latest?.status === 'error' ? SessionExecutionState.ERROR
        : running ? SessionExecutionState.PROCESSING : SessionExecutionState.IDLE,
      turnId: latest?.id ?? null, roundId: round?.id ?? null,
      phase: !running ? null : pendingTools.length ? ProcessingPhase.TOOL_CONFIRMING
        : round?.items.some(item => item.type === 'tool' && item.status === 'running')
          ? ProcessingPhase.TOOL_CALLING : ProcessingPhase.THINKING,
      pendingTools, error: latest?.error ?? null,
    });
    const [failure] = failed.values();
    if (failed.size > 0) throw failure;
  }

  public updateDialogTurn(
    sessionId: string,
    dialogTurnId: string,
    updater: (turn: DialogTurn) => DialogTurn,
    options?: { touchActivity?: boolean }
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const turns = session.dialogTurns;
      const index = indexOfDialogTurn(turns, dialogTurnId);
      if (index < 0) return prev;
      const updated = updater(turns[index]);
      if (updated === turns[index]) return prev;
      const updatedDialogTurns = turns.slice();
      updatedDialogTurns[index] = updated;

      const updatedSession = {
        ...session,
        dialogTurns: updatedDialogTurns,
        lastActiveAt: options?.touchActivity === false
          ? session.lastActiveAt
          : Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Replace a provisional Turn in place so projected counts and cached history
   * keep one stable ordinal across runtime adoption.
   */
  public replaceOptimisticDialogTurn(
    sessionId: string,
    optimisticTurnId: string,
    replacement: DialogTurn,
  ): boolean {
    let replaced = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;
      const localIndex = session.dialogTurns.findIndex(turn => turn.id === optimisticTurnId);
      if (localIndex < 0) return prev;

      const dialogTurns = [...session.dialogTurns];
      dialogTurns[localIndex] = replacement;
      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        dialogTurns,
        lastUserDialogMode: this.deriveLastUserDialogMode(dialogTurns),
        lastActiveAt: Date.now(),
      });
      replaced = true;
      return { ...prev, sessions: newSessions };
    });

    if (replaced) {
      const view = this.sessionHistoryViews.get(sessionId);
      if (view) {
        view.loadedRanges = view.loadedRanges.map(range => ({
          ...range,
          turns: range.turns.map(turn => turn.id === optimisticTurnId ? replacement : turn),
        }));
      }
    }
    return replaced;
  }

  /**
   * Add image analysis phase to dialog turn
   */
  public addImageAnalysisPhase(
    sessionId: string, 
    dialogTurnId: string, 
    imageContexts: import('@/shared/types/context').ImageContext[]
  ): void {
    this.updateDialogTurn(sessionId, dialogTurnId, turn => {
      const imageAnalysisItems: FlowImageAnalysisItem[] = imageContexts.map((ctx, index) => ({
        id: `img-analysis-${ctx.id}`,
        type: 'image-analysis',
        imageContext: ctx,
        result: null,
        status: 'analyzing',
        timestamp: Date.now() + index,
      }));

      return {
        ...turn,
        imageAnalysisPhase: {
          items: imageAnalysisItems,
          status: 'analyzing',
          startTime: Date.now(),
        },
        status: 'image_analyzing',
      };
    });
  }

  /**
   * Update image analysis results
   */
  public updateImageAnalysisResults(
    sessionId: string,
    dialogTurnId: string,
    results: ImageAnalysisResult[]
  ): void {
      this.updateDialogTurn(sessionId, dialogTurnId, turn => {
        if (!turn.imageAnalysisPhase) {
          log.warn('Attempting to update non-existent image analysis phase', { sessionId, dialogTurnId });
          return turn;
        }

      const updatedItems: FlowImageAnalysisItem[] = turn.imageAnalysisPhase.items.map(item => {
        const result = results.find(r => r.image_id === item.imageContext.id);
        if (result) {
          return {
            ...item,
            result,
            status: 'completed' as const,
          };
        }
        return item;
      });

      const allCompleted = updatedItems.every(item => item.status === 'completed');

      return {
        ...turn,
        imageAnalysisPhase: {
          ...turn.imageAnalysisPhase,
          items: updatedItems,
          status: allCompleted ? 'completed' : 'analyzing',
          endTime: allCompleted ? Date.now() : undefined,
        },
        status: allCompleted ? 'pending' : 'image_analyzing',
      };
    });
  }

  /**
   * Update single image analysis item status (for error handling)
   */
  public updateImageAnalysisItem(
    sessionId: string,
    dialogTurnId: string,
    imageId: string,
    updates: { status?: 'analyzing' | 'completed' | 'error'; error?: string; result?: any }
  ): void {
    this.updateDialogTurn(sessionId, dialogTurnId, turn => {
      if (!turn.imageAnalysisPhase) return turn;

      const updatedItems = turn.imageAnalysisPhase.items.map(item => {
        if (item.imageContext.id === imageId) {
          return { ...item, ...updates };
        }
        return item;
      });

      return {
        ...turn,
        imageAnalysisPhase: {
          ...turn.imageAnalysisPhase,
          items: updatedItems,
        },
      };
    });
  }

  public addModelRound(sessionId: string, dialogTurnId: string, modelRound: ModelRound): void {
    this.updateDialogTurn(sessionId, dialogTurnId, turn => ({
      ...turn,
      modelRounds: [...turn.modelRounds, synchronizeRoundAttempts(modelRound)],
      status: 'processing'
    }));
  }

  public updateModelRound(sessionId: string, dialogTurnId: string, modelRoundId: string, updater: (round: ModelRound) => ModelRound): void {
    this.updateDialogTurn(sessionId, dialogTurnId, turn => ({
      ...turn,
      modelRounds: turn.modelRounds.map(round => 
        round.id === modelRoundId ? synchronizeRoundAttempts(updater(round)) : round
      )
    }));
  }

  /**
   * Batch update multiple model round items (reduces store update frequency)
   */
  public batchUpdateModelRoundItems(
    sessionId: string,
    dialogTurnId: string,
    updates: Array<{ itemId: string; changes: Partial<FlowItem> }>
  ): void {
    if (updates.length === 0) return;

    const navSafe = updates.every(({ changes }) => isStreamingContentOnlyItemUpdate(changes));
    this.streamingUnreadSkipDepth += 1;
    if (navSafe) this.streamingNavSkipDepth += 1;
    try {
      this.updateDialogTurn(sessionId, dialogTurnId, turn =>
        applyBatchModelRoundItemUpdates(turn, updates),
      );
    } finally {
      this.streamingUnreadSkipDepth -= 1;
      if (navSafe) this.streamingNavSkipDepth -= 1;
    }
  }

  public addModelRoundItem(sessionId: string, dialogTurnId: string, item: AnyFlowItem, modelRoundId?: string): void {
    this.streamingUnreadSkipDepth += 1;
    try {
      this.updateDialogTurn(sessionId, dialogTurnId, turn => {
        const result = appendModelRoundItem(turn, item, modelRoundId);
        if (result.missingRoundReason === 'round_not_found') {
          log.warn('Model round not found', { sessionId, dialogTurnId, modelRoundId });
        } else if (result.missingRoundReason === 'no_rounds') {
          log.warn('No available model rounds', { sessionId, dialogTurnId });
        }
        return result.turn;
      });
    } finally {
      this.streamingUnreadSkipDepth -= 1;
    }
  }

  /**
   * Silent add ModelRound item (does not trigger listeners)
   * Used for batch update scenarios
   */
  public addModelRoundItemSilent(sessionId: string, dialogTurnId: string, item: AnyFlowItem, modelRoundId?: string): void {
    const prevSilentMode = this.silentMode;
    this.silentMode = true;
    try {
      this.addModelRoundItem(sessionId, dialogTurnId, item, modelRoundId);
    } finally {
      this.silentMode = prevSilentMode;
    }
  }

  public updateModelRoundItem(sessionId: string, dialogTurnId: string, itemId: string, updates: Partial<FlowItem>): boolean {
    let updated = false;
    const navSafe = isStreamingContentOnlyItemUpdate(updates);
    this.streamingUnreadSkipDepth += 1;
    if (navSafe) this.streamingNavSkipDepth += 1;
    try {
      this.updateDialogTurn(sessionId, dialogTurnId, turn => {
        const result = applyModelRoundItemUpdate(turn, itemId, updates);
        updated = result.updated;
        if (!updated) {
          log.warn('Item not found for update', { sessionId, dialogTurnId, itemId });
        }
        return result.turn;
      });
    } finally {
      this.streamingUnreadSkipDepth -= 1;
      if (navSafe) this.streamingNavSkipDepth -= 1;
    }
    if (!updated) {
      markRuntimeSessionProjectionStale(getActiveSurfaceScope().surfaceId, sessionId);
    }
    return updated;
  }

  /**
   * Silent update ModelRound item (does not trigger listeners)
   * Used for batch update scenarios
   */
  public updateModelRoundItemSilent(
    sessionId: string, dialogTurnId: string, itemId: string, updates: Partial<FlowItem>,
    source?: 'narrative-delta',
  ): boolean {
    // TextChunkModule also stamps time, retry identity and thinking UI flags.
    // Unlike a generic tool status patch, continuing that item cannot change
    // turn lifecycle, pending tools or any navigation fact.
    if (source === 'narrative-delta') this.streamingNavSkipDepth += 1;
    const prevSilentMode = this.silentMode;
    this.silentMode = true;
    try {
      return this.updateModelRoundItem(sessionId, dialogTurnId, itemId, updates);
    } finally {
      this.silentMode = prevSilentMode;
      if (source === 'narrative-delta') this.streamingNavSkipDepth -= 1;
    }
  }

  /**
   * Find tool item (for early detection updates)
   */
  public findToolItem(sessionId: string, dialogTurnId: string, toolUseId: string): FlowItem | null {
    const session = this.state.sessions.get(sessionId);
    if (!session) return null;

    const dialogTurn = session.dialogTurns.find(turn => turn.id === dialogTurnId);
    if (!dialogTurn) return null;

    return findToolItemInTurn(dialogTurn, toolUseId);
  }

  public updateTokenUsage(
    sessionId: string, 
    tokenUsage: Pick<
      TokenUsage,
      'inputTokens' | 'outputTokens' | 'cachedTokens' | 'totalTokens' | 'turnId' | 'source'
    >,
    dialogTurnId?: string,
    estimatedContextTokens?: number
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const nextTokenUsage: TokenUsage = {
        inputTokens: tokenUsage.inputTokens,
        outputTokens: tokenUsage.outputTokens,
        cachedTokens: tokenUsage.cachedTokens,
        totalTokens: tokenUsage.totalTokens,
        timestamp: Date.now(),
        ...(tokenUsage.turnId ? { turnId: tokenUsage.turnId } : {}),
        ...(tokenUsage.source ? { source: tokenUsage.source } : {}),
      };
      let dialogTurns = session.dialogTurns;
      if (dialogTurnId) {
        const turnIndex = session.dialogTurns.findIndex(turn => turn.id === dialogTurnId);
        if (turnIndex !== -1) {
          const previousTurnUsage = session.dialogTurns[turnIndex].tokenUsage;
          const accumulatedOutputTokens = previousTurnUsage
            ? (
                typeof previousTurnUsage.outputTokens === 'number' &&
                typeof nextTokenUsage.outputTokens === 'number'
                  ? previousTurnUsage.outputTokens + nextTokenUsage.outputTokens
                  : undefined
              )
            : nextTokenUsage.outputTokens;
          const accumulatedTurnUsage: TokenUsage = {
            inputTokens: (previousTurnUsage?.inputTokens ?? 0) + nextTokenUsage.inputTokens,
            outputTokens: accumulatedOutputTokens,
            cachedTokens: previousTurnUsage
              ? (typeof previousTurnUsage.cachedTokens === 'number' && typeof nextTokenUsage.cachedTokens === 'number'
                ? previousTurnUsage.cachedTokens + nextTokenUsage.cachedTokens : undefined)
              : nextTokenUsage.cachedTokens,
            totalTokens: (previousTurnUsage?.totalTokens ?? 0) + nextTokenUsage.totalTokens,
            timestamp: nextTokenUsage.timestamp,
          };
          dialogTurns = [...session.dialogTurns];
          dialogTurns[turnIndex] = {
            ...dialogTurns[turnIndex],
            tokenUsage: accumulatedTurnUsage,
          };
        }
      }

      const updatedSession = {
        ...session,
        currentTokenUsage: estimatedContextTokens !== undefined
          ? { ...nextTokenUsage, inputTokens: estimatedContextTokens, totalTokens: estimatedContextTokens, estimated: true }
          : nextTokenUsage,
        dialogTurns
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public updateAcpContextUsage(
    sessionId: string,
    contextUsage: { used: number; size: number; cost?: { amount: number; currency: string } }
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const nextUsage: AcpContextUsage = {
        used: contextUsage.used,
        size: contextUsage.size,
        timestamp: Date.now(),
      };
      if (contextUsage.cost) {
        nextUsage.cost = contextUsage.cost;
      }

      const currentUsage = session.currentAcpContextUsage;
      if (
        currentUsage &&
        currentUsage.used === nextUsage.used &&
        currentUsage.size === nextUsage.size &&
        currentUsage.cost?.amount === nextUsage.cost?.amount &&
        currentUsage.cost?.currency === nextUsage.cost?.currency
      ) {
        return prev;
      }

      const updatedSession = {
        ...session,
        currentAcpContextUsage: nextUsage,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public rollbackTokenUsage(): void {
  }

  public updateSessionMaxContextTokens(sessionId: string, maxContextTokens: number | undefined, budget?: Session['reportedCompactionBudget']): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      if (session.maxContextTokens === maxContextTokens && (!budget ||
        (session.reportedCompactionBudget?.model === budget.model && session.reportedCompactionBudget.threshold === budget.threshold))) return prev;

      const updatedSession = {
        ...session,
        maxContextTokens,
        ...(budget ? { reportedCompactionBudget: budget } : {}),
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public setError(sessionId: string, error: string | null): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const updatedSession: Session = {
        ...session,
        error,
        status: error ? 'error' as const : 'idle' as const,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public markSessionFinished(sessionId: string, timestamp: number = Date.now()): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const updatedSession: Session = {
        ...session,
        lastActiveAt: timestamp,
        lastFinishedAt: timestamp,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public markSessionUnreadCompletion(
    sessionId: string,
    completionKind: 'completed' | 'error' | 'interrupted',
    turnId?: string,
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const turn = turnId ? session.dialogTurns.find(candidate => candidate.id === turnId) : lastUserDialogTurn(session);
      const updatedSession: Session = {
        ...session,
        hasUnreadCompletion: completionKind,
        unreadCompletionTurnId: turnId ?? turn?.id,
        unreadCompletionGeneration: turn?.recovery?.executionGeneration ?? turn?.recoveryEpoch,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return { ...prev, sessions: newSessions };
    });
    this.onPersistUnreadCompletion?.(sessionId, completionKind);
  }

  public clearSessionUnreadCompletion(sessionId: string): void {
    let didClear = false;
    // Explicit acknowledgement also works before the transcript is hydrated.
    // Bind it to the host summary so a later status refresh cannot restore it.
    const summary = sessionActivityStore.get(sessionId)?.summary;
    const acknowledgedSummaryTurn = summary?.unreadTurn ?? summary?.lastTurn;
    // The receipt names the host's record of the result; capture it before the
    // unread fields are cleared, so the persisted acknowledgement can match.
    let receipt: SessionLastTurn | undefined;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || !session.hasUnreadCompletion) return prev;
      receipt = acknowledgedSummaryTurn ?? session.unreadCompletionReceipt;

      const updatedSession: Session = {
        ...session,
        hasUnreadCompletion: undefined,
        unreadCompletionTurnId: undefined,
        unreadCompletionGeneration: undefined,
        unreadCompletionReceipt: undefined,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      didClear = true;
      return { ...prev, sessions: newSessions };
    });
    if (didClear) {
      const turn = lastUserDialogTurn(this.state.sessions.get(sessionId));
      if (acknowledgedSummaryTurn) sessionActivityStore.acknowledge(sessionId, acknowledgedSummaryTurn.turnId,
        acknowledgedSummaryTurn.executionGeneration, acknowledgedSummaryTurn.recoveryPending);
      else if (turn) sessionActivityStore.acknowledge(sessionId, turn.id,
        turn.recovery?.executionGeneration ?? turn.recoveryEpoch, isTurnAwaitingRecovery(turn));
      this.onPersistUnreadCompletion?.(sessionId, undefined, receipt);
    }
  }

  /**
   * Acknowledge every unread completion at once. Each session still goes through
   * `clearSessionUnreadCompletion` so persisted receipts and activity
   * acknowledgements stay identical to clearing them one by one.
   */
  public clearAllSessionUnreadCompletions(): number {
    const unread: string[] = [];
    for (const session of this.state.sessions.values()) {
      if (session.hasUnreadCompletion) unread.push(session.sessionId);
    }
    for (const sessionId of unread) this.clearSessionUnreadCompletion(sessionId);
    return unread.length;
  }

  /** Mirror only the summary's read marker, never its state into the Turn model. */
  public applySessionActivityReceipt(summary: SessionActivitySummary): void {
    this.setState(prev => {
      const session = prev.sessions.get(summary.sessionId);
      if (!session || session.config.dispatchJobId) return prev;
      const unreadTurn = summary.unreadTurn ?? summary.lastTurn;
      const turnId = summary.unreadCompletion ? unreadTurn?.turnId : undefined;
      const generation = summary.unreadCompletion ? unreadTurn?.executionGeneration : undefined;
      if (session.hasUnreadCompletion === summary.unreadCompletion && session.unreadCompletionTurnId === turnId
        && session.unreadCompletionGeneration === generation) return prev;
      const sessions = new Map(prev.sessions);
      sessions.set(summary.sessionId, {
        ...session, hasUnreadCompletion: summary.unreadCompletion, unreadCompletionTurnId: turnId,
        unreadCompletionGeneration: generation,
        unreadCompletionReceipt: summary.unreadCompletion ? unreadTurn : undefined,
      });
      return { ...prev, sessions };
    });
  }

  public setSessionNeedsAttention(
    sessionId: string,
    attentionKind: 'ask_user' | 'tool_confirm'
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      const updatedSession: Session = {
        ...session,
        needsUserAttention: attentionKind,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return { ...prev, sessions: newSessions };
    });
    this.onPersistUnreadCompletion?.(sessionId, undefined);
  }

  public clearSessionNeedsAttention(sessionId: string): void {
    let didClear = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || !session.needsUserAttention) return prev;

      const updatedSession: Session = {
        ...session,
        needsUserAttention: undefined,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      didClear = true;
      return { ...prev, sessions: newSessions };
    });
    if (didClear) {
      this.onPersistUnreadCompletion?.(sessionId, undefined);
    }
  }

  public async updateSessionTitle(
    sessionId: string,
    title: string,
    status: 'generating' | 'generated' | 'failed'
  ): Promise<void> {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) return prev;

      // As soon as the user meaningfully interacts with the session we freeze the
      // title to text, so later locale changes do not rewrite real conversation names.
      const nextTitleState = freezeSessionTitleState(title);
      const updatedSession = {
        ...session,
        ...nextTitleState,
        titleStatus: status,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Cancel current session task (UI state update)
   * Called by SessionStateMachine side effects, updates all related states to cancelled
   */
  public cancelSessionTask(sessionId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        log.warn('Session not found', { sessionId });
        return prev;
      }

      const lastDialogTurn = session.dialogTurns[session.dialogTurns.length - 1];
      if (!lastDialogTurn) {
        log.warn('No dialog turns found', { sessionId });
        return prev;
      }

      if (lastDialogTurn.status === 'completed' || lastDialogTurn.status === 'cancelled') {
        return prev;
      }

      const settledAt = Date.now();
      const updatedDialogTurns = session.dialogTurns.map((turn, index) =>
        index === session.dialogTurns.length - 1
          ? settleInterruptedDialogTurn(turn, settledAt)
          : turn
      );

      const updatedSession = {
        ...session,
        dialogTurns: updatedDialogTurns,
        status: 'idle' as const,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      window.dispatchEvent(new CustomEvent('openbitfun:dialog-cancelled', {
        detail: { sessionId }
      }));

      const lastTurn = updatedDialogTurns[updatedDialogTurns.length - 1];
      if (lastTurn && lastTurn.status === 'cancelled') {
        this.saveCancelledDialogTurn(sessionId, lastTurn.id).catch(error => {
          log.error('Failed to save cancelled dialog turn', { sessionId, turnId: lastTurn.id, error });
        });
      }

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Save cancelled dialog turn to disk
   */
  private async saveCancelledDialogTurn(sessionId: string, turnId: string): Promise<void> {
    try {
      const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
      const session = this.state.sessions.get(sessionId);
      if (!session) {
        log.warn('Session not found, skipping save', { sessionId, turnId });
        return;
      }
      if (session.isTransient) {
        return;
      }
      if (isNonLocalDispatchTarget(session.config.dispatchTarget)) {
        return;
      }

      const workspaceId = session.workspaceId ?? session.config.workspaceId;
      if (!workspaceId) {
        log.warn('Workspace ID not available, skipping save', { sessionId, turnId });
        return;
      }

      const dialogTurn = session.dialogTurns.find(turn => turn.id === turnId);
      if (!dialogTurn) {
        log.warn('Dialog turn not found, skipping save', { sessionId, turnId });
        return;
      }

      const turnIndex = resolveStorageTurnIndex(session, dialogTurn);
      if (turnIndex === undefined) {
        log.debug('Cancelled dialog turn has no storage identity, deferring persistence', {
          sessionId,
          turnId,
        });
        return;
      }
      
      const turnData = {
        turnId,
        turnIndex,
        sessionId,
        timestamp: dialogTurn.startTime,
        kind: dialogTurn.kind || 'user_dialog',
        userMessage: {
          id: dialogTurn.userMessage.id,
          content: dialogTurn.userMessage.content,
          timestamp: dialogTurn.userMessage.timestamp,
          metadata: dialogTurn.userMessage.metadata,
        },
        modelRounds: dialogTurn.modelRounds.map((round, roundIndex) => {
          const textItems = round.items
            .filter(item => item.type === 'text')
            .map(item => ({
              id: item.id,
              content: (item as any).content || '',
              isStreaming: false,
              timestamp: item.timestamp,
              status: item.status,
              attemptId: item.attemptId,
              attemptIndex: item.attemptIndex,
            }));
          
          const toolItems = round.items
            .filter(item => item.type === 'tool')
            .map(item => ({
              id: item.id,
              toolName: (item as any).toolName || '',
              interruptionReason: (item as any).interruptionReason,
              toolCall: (item as any).toolCall || { input: {}, id: item.id },
              toolResult: (item as any).toolResult,
              aiIntent: (item as any).aiIntent,
              startTime: (item as any).startTime || item.timestamp,
              endTime: (item as any).endTime,
              status: item.status,
              durationMs: (item as any).durationMs ?? ((item as any).endTime
                ? (item as any).endTime - (item as any).startTime
                : undefined),
              queueWaitMs: (item as any).queueWaitMs,
              preflightMs: (item as any).preflightMs,
              confirmationWaitMs: (item as any).confirmationWaitMs,
              executionMs: (item as any).executionMs,
              attemptId: item.attemptId,
              attemptIndex: item.attemptIndex,
            }));
          
          const thinkingItems = round.items
            .filter(item => item.type === 'thinking')
            .map(item => ({
              id: item.id,
              content: (item as any).content || '',
              isStreaming: false,
              isCollapsed: (item as any).isCollapsed || false,
              timestamp: item.timestamp,
              status: item.status,
              attemptId: item.attemptId,
              attemptIndex: item.attemptIndex,
            }));
          
          return {
            id: round.id,
            turnId,
            roundIndex,
            roundGroupId: round.roundGroupId,
            timestamp: round.startTime,
            renderHints: round.renderHints,
            textItems,
            toolItems,
            thinkingItems,
            startTime: round.startTime,
            endTime: round.endTime || Date.now(),
            durationMs: round.durationMs,
            providerId: round.providerId,
            modelConfigId: round.modelConfigId,
            effectiveModelName: round.effectiveModelName,
          routing: round.routing,
            firstChunkMs: round.firstChunkMs,
            firstVisibleOutputMs: round.firstVisibleOutputMs,
            streamDurationMs: round.streamDurationMs,
            ttftMs: round.ttftMs,
            attemptCount: round.attemptCount,
            attemptDiagnostics: round.attemptDiagnostics,
            failureCategory: round.failureCategory,
            tokenDetails: round.tokenDetails,
            status: round.status
          };
        }),
        startTime: dialogTurn.startTime,
        endTime: dialogTurn.endTime || Date.now(),
        durationMs: (dialogTurn.endTime || Date.now()) - dialogTurn.startTime,
        tokenUsage: dialogTurn.tokenUsage,
        status: 'cancelled' as const
      };

      await sessionAPI.saveSessionTurn(
        turnData,
        this.sessionHistoryWorkspaceId(sessionId));
    } catch (error) {
      log.error('Failed to save cancelled dialog turn', { sessionId, turnId, error });
    }
  }


  /**
   * Initialize by loading persisted session metadata from disk
   * Clears sessions from other workspaces, then loads sessions for the target workspace.
   */
  public async refreshWorkspaceFromDisk(
    workspaceId: string,
    traceSource = 'refresh'
  ): Promise<void> {
    const requestKey = this.getMetadataListRequestKey(workspaceId);
    this.metadataListRequests.delete(requestKey);
    await this.initializeFromDisk(workspaceId, traceSource);
  }

  public hasLoadedWorkspaceMetadata(workspaceId: string): boolean {
    if (!workspaceId) return false;
    return this.loadedMetadataWorkspaces.has(this.getMetadataListRequestKey(workspaceId));
  }

  public async initializeFromDisk(
    workspaceId: string,
    traceSource = 'unknown'
  ): Promise<void> {
    const { remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const requestKey = this.getMetadataListRequestKey(workspaceId);
    const existingRequest = this.metadataListRequests.get(requestKey);
    const remote = isRemoteTraceContext(remoteConnectionId, remoteSshHost);
    if (existingRequest) {
      const completedAtMs = existingRequest.completedAtMs;
      const isRecentCompletedRequest =
        completedAtMs !== undefined &&
        elapsedMs(completedAtMs) <= METADATA_LIST_RECENT_DEDUPE_TTL_MS;

      if (completedAtMs === undefined || isRecentCompletedRequest) {
        startupTrace.markPhase('session_metadata_list_deduped', {
          remote,
          source: traceSource,
          dedupeState: completedAtMs === undefined ? 'in-flight' : 'recent',
        });
        return existingRequest.promise;
      }

      if (existingRequest.cleanupTimer) {
        clearTimeout(existingRequest.cleanupTimer);
      }
      this.metadataListRequests.delete(requestKey);
    }

    let succeeded = false;
    const loadPromise = this.initializeFromDiskUncached(
      workspaceId, traceSource,
    ).then(result => {
      succeeded = result;
    });

    const request: MetadataListRequest = { promise: loadPromise };
    this.metadataListRequests.set(requestKey, request);

    loadPromise.finally(() => {
      const currentRequest = this.metadataListRequests.get(requestKey);
      if (currentRequest !== request) {
        return;
      }

      if (!succeeded) {
        this.metadataListRequests.delete(requestKey);
        return;
      }

      request.completedAtMs = nowMs();
      request.cleanupTimer = setTimeout(() => {
        if (this.metadataListRequests.get(requestKey) === request) {
          this.metadataListRequests.delete(requestKey);
        }
      }, METADATA_LIST_RECENT_DEDUPE_TTL_MS);
    });

    return loadPromise;
  }

  private async loadSessionMetadataModelConfig(): Promise<SessionMetadataModelConfig> {
    const scope = getActiveSurfaceScope();
    const requestKey = scope.key('session-metadata-model-config');
    const existingRequest = this.sessionMetadataModelConfigRequests.get(requestKey);
    if (existingRequest) return existingRequest;

    const request = (async (): Promise<SessionMetadataModelConfig> => {
      let models: any[] = [];
      let defaultModels: Record<string, string> = {};
      try {
        const { configManager } = await import('@/infrastructure/config/services/ConfigManager');
        // ConfigManager already caches individual paths. This second-level
        // cache keeps page processing from repeatedly entering the config
        // service when a catalog traverses several pages in one turn.
        if (!this.sessionMetadataModelConfigUnsubscribe && typeof configManager.onConfigChange === 'function') {
          this.sessionMetadataModelConfigUnsubscribe = configManager.onConfigChange(path => {
            if (path === 'ai' || path === 'ai.models' || path === 'ai.default_models'
              || path.startsWith('ai.models.') || path.startsWith('ai.default_models.')) {
              this.sessionMetadataModelConfigRequests.clear();
            }
          });
        }
        const configData = await configManager.getConfigs([
          'ai.models',
          'ai.default_models',
        ]);

        if (Array.isArray(configData['ai.models'])) {
          models = configData['ai.models'];
        }
        if (
          configData['ai.default_models'] &&
          typeof configData['ai.default_models'] === 'object'
        ) {
          defaultModels = configData['ai.default_models'] as Record<string, string>;
        }
      } catch (error) {
        log.warn('Failed to load model config for session metadata, using defaults', { error });
      }

      return { models, defaultModels };
    })();
    this.sessionMetadataModelConfigRequests.set(requestKey, request);
    return request;
  }

  private async processPersistedSessionMetadataList(
    sessions: any[],
    workspacePath: string,
    remoteConnectionId?: string,
    remoteSshHost?: string,
    modelConfigPromise?: Promise<{
      models: any[];
      defaultModels: Record<string, string>;
    }>,
    includeArchived = false,
  ): Promise<void> {
    const scope = getActiveSurfaceScope();
    const [
      { stateMachineManager },
      { models, defaultModels },
    ] = await Promise.all([
      import('../state-machine'),
      modelConfigPromise ?? this.loadSessionMetadataModelConfig(),
    ]);
    // This page describes the device it was read from. Importing it into
    // whichever surface happens to be rendered now would mix two devices'
    // session lists under one workspace path.
    scope.assertCurrent('processPersistedSessionMetadataList');

    const processSession = async (metadata: any) => {
      try {
        logPersistedDispatchMetadataOverlap(metadata, 'metadata-page');
        scope.assertCurrent('processPersistedSessionMetadata');
        const seededSession = this.isRebuildableSeed(metadata.sessionId);
        const existingSession = seededSession ? undefined : this.state.sessions.get(metadata.sessionId);
        if ((existingSession?.workspaceId || existingSession?.config.workspaceId)
          && !existingSession?.externalPlaceholder
          && !(existingSession?.sessionKind === 'subagent' && existingSession.continuationPolicy === undefined)
          && !existingSession?.externalHistory && !existingSession?.externalBranchOf
          && !metadata.customMetadata?.externalHistoryMode && !metadata.customMetadata?.externalBranchOf) {
          const persistedModel = typeof metadata.modelName === 'string' ? metadata.modelName.trim() : '';
          if (persistedModel && !existingSession.config.modelName?.trim()) {
            this.updateSessionModelName(metadata.sessionId, persistedModel);
          }
          return;
        }
        if (!includeArchived && metadata.status === 'archived') {
          return;
        }

        stateMachineManager.getOrCreate(metadata.sessionId);

        let maxContextTokens = 128128;
        if (metadata.modelName) {
          const model = models.find((m: any) => m.name === metadata.modelName || m.id === metadata.modelName);
          if (model?.context_window) {
            maxContextTokens = model.context_window;
          }
        }

        if (maxContextTokens === 128128) {
          const primaryModelId = defaultModels?.primary;

          if (primaryModelId) {
            const primaryModel = models.find((m: any) => m.id === primaryModelId);
            if (primaryModel?.context_window) {
              maxContextTokens = primaryModel.context_window;
            }
          }
        }

        const legacyRecords = legacySessionWorkspaceCandidates();
        const workspaceId = metadata.workspaceId ?? resolveLegacySessionWorkspace({
          workspacePath: metadata.workspacePath || workspacePath,
          projectWorkspacePath: metadata.projectWorkspacePath,
          remoteConnectionId, remoteSshHost,
        }, legacyRecords)?.id;
        const projectWorkspaceId = metadata.projectWorkspaceId ?? resolveLegacySessionWorkspace({
          workspacePath: metadata.projectWorkspacePath || workspacePath, remoteConnectionId, remoteSshHost,
        }, legacyRecords)?.id;
        const relationship = deriveSessionRelationshipFromMetadata(metadata);
        const titleState = deriveSessionTitleStateFromMetadata(metadata);
        const remoteScope = persistedSessionRemoteScope(
          metadata,
          remoteConnectionId,
          remoteSshHost,
        );

        this.setState(prev => {
          if (!scope.isCurrent()) return prev;
          const existing = seededSession ? undefined : prev.sessions.get(metadata.sessionId);
          this.activeSurface.seededSessions.delete(metadata.sessionId);
          if (existing?.externalPlaceholder) {
            const sessions = new Map(prev.sessions);
            sessions.set(metadata.sessionId, adoptPersistedMetadataIntoPlaceholder(
              existing,
              sessionFromPersistedMetadata(metadata, {
                workspaceId, projectWorkspaceId, workspacePath, remoteConnectionId, remoteSshHost, maxContextTokens,
              }),
            ));
            return { ...prev, sessions };
          }
          if (existing) {
            const continuationPolicy = existing.continuationPolicy ?? relationship.continuationPolicy;
            const importedSource = metadata.customMetadata?.importedFrom ?? existing.importedSource;
            const externalHistory = externalHistoryFromMetadata(metadata.customMetadata);
            const externalBranchOf = metadata.customMetadata?.externalBranchOf;
            const followedFields = externalHistory ? { ...titleState, lastActiveAt: metadata.lastActiveAt } : {};
            if (existing.workspaceId || existing.config.workspaceId || !workspaceId) {
              if (continuationPolicy === existing.continuationPolicy && importedSource === existing.importedSource
                && (!externalHistory || (existing.title === titleState.title && existing.lastActiveAt === metadata.lastActiveAt))
                && JSON.stringify(externalHistory) === JSON.stringify(existing.externalHistory)
                && JSON.stringify(externalBranchOf) === JSON.stringify(existing.externalBranchOf)) return prev;
              const sessions = new Map(prev.sessions);
              sessions.set(metadata.sessionId, { ...existing, ...followedFields, continuationPolicy, importedSource, externalHistory, externalBranchOf });
              return { ...prev, sessions };
            }
            const sessions = new Map(prev.sessions);
            sessions.set(metadata.sessionId, {
              ...existing, ...followedFields, workspaceId, projectWorkspaceId, continuationPolicy, importedSource, externalHistory, externalBranchOf,
              workspacePath: metadata.workspacePath || workspacePath,
              projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
              ...remoteScope,
              config: { ...existing.config, workspaceId, projectWorkspaceId,
                workspacePath: metadata.workspacePath || workspacePath,
                projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
                executionTarget: metadata.executionTarget,
              },
            });
            return { ...prev, sessions };
          }

          const session = sessionFromPersistedMetadata(metadata, {
            workspaceId, projectWorkspaceId, workspacePath, remoteConnectionId, remoteSshHost, maxContextTokens,
          });

          const newSessions = new Map(prev.sessions);
          newSessions.set(metadata.sessionId, session);

          return {
            ...prev,
            sessions: newSessions,
          };
        });
      } catch (error) {
        if (isSurfaceChangedError(error)) {
          throw error;
        }
        log.warn('Failed to process persisted session metadata', {
          sessionId: metadata?.sessionId,
          error,
        });
      }
    };

    // A page commonly contains several rows. Keep the existing state update
    // semantics, but publish the resulting page as one store notification so
    // navigation selectors do not rerender once per row.
    this.beginStateBatch();
    try {
      await Promise.all(sessions.map(processSession));
    } finally {
      this.endStateBatch(scope);
    }
  }

  /** Whether the rendered surface still holds an unpromoted background seed. */
  public hasUnpromotedSeed(sessionId: string): boolean {
    return this.isRebuildableSeed(sessionId);
  }

  /** A seed may be replaced only until the session has history or runtime state. */
  private isRebuildableSeed(sessionId: string): boolean {
    const container = this.activeSurface;
    if (!container.seededSessions.has(sessionId)) return false;
    const session = container.state.sessions.get(sessionId);
    if (session && session.dialogTurns.length === 0 && session.historyState === 'metadata-only') return true;
    container.seededSessions.delete(sessionId);
    return false;
  }

  private surfaceSessionListeners = new Set<(surfaceId: DeviceSurfaceId, change: 'updated' | 'discarded') => void>();

  /** Sessions of any surface's container, for background-device navigation. */
  public getSurfaceSessions(surfaceId: DeviceSurfaceId): ReadonlyMap<string, Session> {
    return this.surfaceContainers.get(surfaceId)?.state.sessions ?? EMPTY_SESSION_MAP;
  }

  /** Directory projections also need to know when their container was disposed. */
  public subscribeSurfaceSessions(listener: (surfaceId: DeviceSurfaceId, change: 'updated' | 'discarded') => void): () => void {
    this.surfaceSessionListeners.add(listener);
    return () => { this.surfaceSessionListeners.delete(listener); };
  }

  private notifySurfaceSessions(surfaceId: DeviceSurfaceId, change: 'updated' | 'discarded' = 'updated'): void {
    for (const listener of Array.from(this.surfaceSessionListeners)) {
      try {
        listener(surfaceId, change);
      } catch (error) {
        log.warn('Surface session listener threw', { error });
      }
    }
  }

  /**
   * Project a background device's catalog pages into that device's container,
   * using the same Session projection as a metadata page. Navigation then
   * draws the device the same way before and after it is rendered, and a
   * switch finds its sessions already present. The rendered surface is never
   * seeded: its live reads own it.
   *
   * `onlyMissing` adds sessions the container lacks and leaves every other
   * one as it is: for pages older than what the container already holds.
   */
  public seedSurfaceSessions(
    surfaceId: DeviceSurfaceId,
    pages: readonly BackgroundSessionPage[],
    options: { onlyMissing?: boolean } = {},
  ): void {
    if (surfaceId === getActiveSurfaceId()) return;
    let container = this.surfaceContainers.get(surfaceId);
    if (!container) {
      container = createSurfaceStateContainer(surfaceId);
      this.surfaceContainers.set(surfaceId, container);
    }
    const sessions = new Map(container.state.sessions);
    let changed = false;
    for (const page of pages) {
      for (const metadata of page.sessions) {
        if (metadata.status === 'archived' || !isPublishedHistoryRecord(metadata)) continue;
        const existing = sessions.get(metadata.sessionId);
        if (existing && options.onlyMissing) continue;
        let seeded = container.seededSessions.has(metadata.sessionId);
        if (seeded && existing && (existing.dialogTurns.length > 0 || existing.historyState !== 'metadata-only')) {
          // Opened since it was seeded: it is a loaded session now.
          container.seededSessions.delete(metadata.sessionId);
          seeded = false;
        }
        if (existing && !seeded) {
          // A session this window loaded keeps its state; only the catalog
          // facts navigation shows are refreshed.
          const titleState = deriveSessionTitleStateFromMetadata(metadata);
          const lastFinishedAt = deriveLastFinishedAtFromMetadata(metadata);
          if (existing.title === titleState.title && existing.lastActiveAt === metadata.lastActiveAt
            && existing.lastFinishedAt === lastFinishedAt && existing.persistedStatus === metadata.status
            && existing.hasUnreadCompletion === metadata.unreadCompletion
            && existing.needsUserAttention === metadata.needsUserAttention) continue;
          sessions.set(metadata.sessionId, {
            ...existing, title: titleState.title, titleSource: titleState.titleSource,
            titleI18nKey: titleState.titleI18nKey, titleI18nParams: titleState.titleI18nParams,
            lastActiveAt: metadata.lastActiveAt, lastFinishedAt, persistedStatus: metadata.status,
            hasUnreadCompletion: metadata.unreadCompletion, needsUserAttention: metadata.needsUserAttention,
            unreadCompletionReceipt: persistedUnreadReceipt(metadata),
          });
          changed = true;
          continue;
        }
        const record: SeededSessionRecord = {
          metadata, workspaceId: metadata.workspaceId ?? page.workspaceId, workspacePath: page.workspacePath,
          remoteConnectionId: page.remoteConnectionId, remoteSshHost: page.remoteSshHost,
        };
        const previous = container.seededSessions.get(metadata.sessionId);
        if (previous && JSON.stringify(previous.metadata) === JSON.stringify(metadata)) continue;
        container.seededSessions.set(metadata.sessionId, record);
        sessions.set(metadata.sessionId, sessionFromPersistedMetadata(metadata, {
          workspaceId: record.workspaceId,
          projectWorkspaceId: metadata.projectWorkspaceId ?? record.workspaceId,
          workspacePath: record.workspacePath,
          remoteConnectionId: record.remoteConnectionId,
          remoteSshHost: record.remoteSshHost,
          maxContextTokens: DEFAULT_SEEDED_CONTEXT_TOKENS,
        }));
        changed = true;
      }
    }
    if (!changed) return;
    container.state = { ...container.state, sessions };
    this.notifySurfaceSessions(surfaceId);
  }

  /**
   * Rebuild the rendered surface's seeded sessions through the normal
   * metadata path (model context window, state machines) before they are
   * opened. Untouched seeds only; a session that already has history stays.
   */
  public async promoteSeededSessions(targetSessionId?: string): Promise<void> {
    const container = this.activeSurface;
    const scope = getActiveSurfaceScope();
    const byWorkspace = new Map<string, SeededSessionRecord[]>();
    for (const [sessionId, record] of container.seededSessions) {
      if (targetSessionId !== undefined && sessionId !== targetSessionId) continue;
      if (!this.isRebuildableSeed(sessionId)) continue;
      const group = byWorkspace.get(record.workspaceId) ?? [];
      group.push(record);
      byWorkspace.set(record.workspaceId, group);
    }
    for (const records of byWorkspace.values()) {
      scope.assertCurrent('promote device catalog sessions');
      const [first] = records;
      await this.processPersistedSessionMetadataList(
        records.map(record => record.metadata), first.workspacePath, first.remoteConnectionId, first.remoteSshHost,
      );
    }
    scope.assertCurrent('finish device catalog session promotion');
  }

  /**
   * Remove sessions a background device's host no longer lists (deleted or
   * archived there). Never touches the rendered surface or a draft.
   */
  public dropSurfaceSessions(surfaceId: DeviceSurfaceId, sessionIds: readonly string[]): void {
    if (surfaceId === getActiveSurfaceId() || sessionIds.length === 0) return;
    const container = this.surfaceContainers.get(surfaceId);
    if (!container) return;
    const sessions = new Map(container.state.sessions);
    let changed = false;
    for (const sessionId of sessionIds) {
      const session = sessions.get(sessionId);
      if (!session || session.isTransient || isUnmaterializedSessionDraft(session)) continue;
      sessions.delete(sessionId);
      container.seededSessions.delete(sessionId);
      changed = true;
    }
    if (!changed) return;
    container.state = { ...container.state, sessions };
    this.notifySurfaceSessions(surfaceId);
  }

  /** Drop seeds of a surface (account change); loaded sessions are untouched. */
  public discardSeededSessions(surfaceId: DeviceSurfaceId): void {
    const container = this.surfaceContainers.get(surfaceId);
    if (!container || container.seededSessions.size === 0 || surfaceId === getActiveSurfaceId()) return;
    const sessions = new Map(container.state.sessions);
    for (const sessionId of container.seededSessions.keys()) sessions.delete(sessionId);
    container.seededSessions.clear();
    container.state = { ...container.state, sessions };
    this.notifySurfaceSessions(surfaceId);
  }

  /**
   * Adopt metadata the rendered device's host already returned (for example a
   * device catalog page read just before this device was rendered), so a
   * cross-device open needs no second round trip. Records are host-authored;
   * they go through the same projection as a metadata page.
   */
  public async adoptHostSessionMetadata(workspaceId: string, sessions: readonly SessionMetadata[]): Promise<void> {
    if (sessions.length === 0) return;
    const { workspacePath, remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    await this.processPersistedSessionMetadataList(sessions.filter(isPublishedHistoryRecord), workspacePath, remoteConnectionId, remoteSshHost);
  }

  /**
   * Opt-in archived projection for navigation views. Normal session hydration
   * keeps archived records out of the working set until this is requested.
   */
  public async loadArchivedSessionMetadata(
    workspaceId: string,
  ): Promise<void> {
    const { workspacePath, remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
    const sessions = await sessionAPI.listArchivedSessions(workspaceId);
    await this.processPersistedSessionMetadataList(
      sessions,
      workspacePath,
      remoteConnectionId,
      remoteSshHost,
      undefined,
      true,
    );
  }

  /**
   * Ensure a search/deep-link target has a metadata projection before the
   * canonical session activation flow runs. This deliberately loads one
   * authoritative record instead of teaching callers how to synthesize a
   * FlowChat Session from persistence DTOs.
   */
  public async ensurePersistedSessionMetadata(
    sessionId: string,
    workspaceId: string,
    force = false,
  ): Promise<boolean> {
    const scope = getActiveSurfaceScope();
    const existing = this.state.sessions.get(sessionId);
    if (!force && (existing?.workspaceId || existing?.config.workspaceId)
      && !(existing?.sessionKind === 'subagent' && existing.continuationPolicy === undefined)) {
      return true;
    }

    const { workspacePath, remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
    const metadata = await sessionAPI.loadSessionMetadata(sessionId, workspaceId);
    scope.assertCurrent('load linked session metadata');
    if (!metadata || metadata.status === 'archived') {
      // A newly created draft or live in-memory session may not have persisted
      // metadata on disk yet; keep it addressable instead of reporting missing.
      if (!metadata && existing && existing.persistedStatus !== 'archived') {
        if (!existing.workspaceId && !existing.config.workspaceId) {
          this.setState(prev => {
            const current = prev.sessions.get(sessionId);
            if (!current || current.workspaceId || current.config.workspaceId) return prev;
            const sessions = new Map(prev.sessions);
            sessions.set(sessionId, {
              ...current,
              workspaceId,
              projectWorkspaceId: current.projectWorkspaceId ?? workspaceId,
              workspacePath: current.workspacePath || workspacePath,
              projectWorkspacePath: current.projectWorkspacePath || workspacePath,
              config: {
                ...current.config,
                workspaceId,
                projectWorkspaceId: current.config.projectWorkspaceId ?? workspaceId,
                workspacePath: current.config.workspacePath || workspacePath,
                projectWorkspacePath: current.config.projectWorkspacePath || workspacePath,
              },
            });
            return { ...prev, sessions };
          });
        }
        return true;
      }
      return false;
    }

    // Legacy or ACP persisted records may omit workspaceId on disk even though
    // the caller loaded them from an authoritative workspace storage directory.
    const enrichedMetadata = {
      ...metadata,
      workspaceId: metadata.workspaceId ?? workspaceId,
      projectWorkspaceId: metadata.projectWorkspaceId ?? metadata.workspaceId ?? workspaceId,
      // Direct loads remain available to a parent inspector. Very old records
      // can lack the relationship consumed by the FlowChat projection.
      ...(isInternalHistoryRecord(metadata) && !metadata.relationship?.kind && !metadata.customMetadata?.kind
        ? { relationship: { ...metadata.relationship, kind: 'subagent' as const } } : {}),
    };

    await this.processPersistedSessionMetadataList(
      [enrichedMetadata],
      workspacePath,
      remoteConnectionId,
      remoteSshHost,
    );
    const resolved = this.state.sessions.get(sessionId);
    return Boolean(resolved?.workspaceId ?? resolved?.config.workspaceId);
  }

  public async loadSessionMetadataPage(
    workspaceId: string,
    limit: number,
    cursor?: string,
    traceSource = 'unknown',
    options?: { fresh?: boolean; query?: SessionCatalogQuery; dedupeInFlight?: boolean },
  ): Promise<SessionMetadataPage> {
    const { remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const requestKey = this.getMetadataPageRequestKey(
      workspaceId, limit, cursor,
    ) + JSON.stringify(options?.query ?? null);
    const existingRequest = this.metadataPageRequests.get(requestKey);
    const remote = isRemoteTraceContext(remoteConnectionId, remoteSshHost);
    if (existingRequest && (options?.dedupeInFlight && existingRequest.completedAtMs === undefined)) {
      return existingRequest.promise;
    }
    if (existingRequest && !options?.fresh) {
      const completedAtMs = existingRequest.completedAtMs;
      const isRecentCompletedRequest =
        completedAtMs !== undefined &&
        elapsedMs(completedAtMs) <= METADATA_LIST_RECENT_DEDUPE_TTL_MS;

      if (completedAtMs === undefined || isRecentCompletedRequest) {
        startupTrace.markPhase('session_metadata_page_deduped', {
          remote,
          source: traceSource,
          cursor: cursor || null,
          limit,
          dedupeState: completedAtMs === undefined ? 'in-flight' : 'recent',
        });
        return existingRequest.promise;
      }
    }

    if (existingRequest) {
      if (existingRequest.cleanupTimer) clearTimeout(existingRequest.cleanupTimer);
      this.metadataPageRequests.delete(requestKey);
    }

    const loadPromise = this.loadSessionMetadataPageUncached(
      workspaceId, limit, cursor, traceSource, options?.query,
    );

    const request: MetadataPageRequest = { promise: loadPromise };
    this.metadataPageRequests.set(requestKey, request);

    loadPromise
      .then(() => {
        const currentRequest = this.metadataPageRequests.get(requestKey);
        if (currentRequest !== request) {
          return;
        }

        request.completedAtMs = nowMs();
        request.cleanupTimer = setTimeout(() => {
          if (this.metadataPageRequests.get(requestKey) === request) {
            this.metadataPageRequests.delete(requestKey);
          }
        }, METADATA_LIST_RECENT_DEDUPE_TTL_MS);
      })
      .catch(() => {
        if (this.metadataPageRequests.get(requestKey) === request) {
          this.metadataPageRequests.delete(requestKey);
        }
      });

    return loadPromise;
  }

  private async loadSessionMetadataPageUncached(
    workspaceId: string,
    limit: number,
    cursor?: string,
    traceSource = 'unknown',
    query?: SessionCatalogQuery,
  ): Promise<SessionMetadataPage> {
    const { workspacePath, remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const activityScope = getActiveSurfaceScope();
    const activityRead = sessionActivityStore.beginRead(activityScope.surfaceId);
    const traceStartedAt = nowMs();
    const remote = isRemoteTraceContext(remoteConnectionId, remoteSshHost);
    const metadataListTraceId = `metadata-page-${Math.random().toString(36).slice(2, 8)}`;
    startupTrace.markPhase('session_metadata_page_start', {
      remote,
      source: traceSource,
      metadataListTraceId,
      cursor: cursor || null,
      limit,
    });

    try {
      const importStartedAt = nowMs();
      startupTrace.markPhase('session_metadata_api_import_start', {
        remote,
        source: traceSource,
        metadataListTraceId,
      });
      const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
      startupTrace.markPhase('session_metadata_api_import_end', {
        remote,
        source: traceSource,
        metadataListTraceId,
        durationMs: elapsedMs(importStartedAt),
      });
      let page: SessionMetadataPage;
      let modelConfigPromise: Promise<{
        models: any[];
        defaultModels: Record<string, string>;
      }> | undefined;
      const pageRequestStartedAt = nowMs();
      try {
        startupTrace.markPhase('session_metadata_page_request_start', {
          remote,
          source: traceSource,
          metadataListTraceId,
          command: 'list_persisted_sessions_page',
        });
        const pagePromise = sessionAPI.listSessionsPage({
          workspaceId, limit, cursor,
          ...(query ? { query } : {}),
        });
        modelConfigPromise = this.loadSessionMetadataModelConfig();
        page = await pagePromise;
        startupTrace.markPhase('session_metadata_page_request_end', {
          remote,
          source: traceSource,
          metadataListTraceId,
          command: 'list_persisted_sessions_page',
          durationMs: elapsedMs(pageRequestStartedAt),
        });
      } catch (error) {
        if (!isUnsupportedTauriCommandError(error, 'list_persisted_sessions_page')) {
          startupTrace.markPhase('session_metadata_page_request_failed', {
            remote,
            source: traceSource,
            metadataListTraceId,
            command: 'list_persisted_sessions_page',
            durationMs: elapsedMs(pageRequestStartedAt),
          });
          throw error;
        }

        const fallbackStartedAt = nowMs();
        startupTrace.markPhase('session_metadata_page_request_start', {
          remote,
          source: traceSource,
          metadataListTraceId,
          command: 'list_persisted_sessions',
          fallback: true,
        });
        const sessions = await sessionAPI.listSessions(workspaceId);
        startupTrace.markPhase('session_metadata_page_request_end', {
          remote,
          source: traceSource,
          metadataListTraceId,
          command: 'list_persisted_sessions',
          fallback: true,
          durationMs: elapsedMs(fallbackStartedAt),
        });
        page = {
          sessions,
          totalTopLevelCount: sessions.length,
          loadedTopLevelCount: sessions.length,
          nextCursor: undefined,
          hasMore: false,
        };
      }

      page = publishedSessionPage(page);
      await this.processPersistedSessionMetadataList(
        page.sessions,
        workspacePath,
        remoteConnectionId,
        remoteSshHost,
        modelConfigPromise,
      );
      if (activityScope.isCurrent() && page.activities) {
        sessionActivityStore.applyRead(activityRead, page.activities);
      }
      startupTrace.markPhase('session_metadata_page_end', {
        remote,
        source: traceSource,
        metadataListTraceId,
        sessionCount: page.sessions.length,
        totalTopLevelCount: page.totalTopLevelCount,
        loadedTopLevelCount: page.loadedTopLevelCount,
        hasMore: page.hasMore,
        durationMs: elapsedMs(traceStartedAt),
      });
      return page;
    } catch (error) {
      startupTrace.markPhase('session_metadata_page_failed', {
        remote,
        source: traceSource,
        metadataListTraceId,
        durationMs: elapsedMs(traceStartedAt),
      });
      if (isSurfaceChangedError(error)) {
        // The page belongs to a device this window no longer renders. Its own
        // container kept whatever landed; abandoning is not a load failure.
        log.debug('Abandoned a session metadata page after a device surface switch', {
          workspacePath,
          source: traceSource,
        });
        throw error;
      }
      log.error('Failed to load persisted session metadata page', error);
      throw error;
    }
  }

  private async initializeFromDiskUncached(
    workspaceId: string,
    traceSource = 'unknown'
  ): Promise<boolean> {
    const { workspacePath, remoteConnectionId, remoteSshHost } = this.workspaceForId(workspaceId);
    const traceStartedAt = nowMs();
    const remote = isRemoteTraceContext(remoteConnectionId, remoteSshHost);
    const metadataListTraceId = `metadata-${Math.random().toString(36).slice(2, 8)}`;
    let sessionCount = 0;
    startupTrace.markPhase('session_metadata_list_start', {
      remote,
      source: traceSource,
      metadataListTraceId,
    });
    const scope = getActiveSurfaceScope();
    try {
      const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
      const sessions = await sessionAPI.listSessions(workspaceId);
      sessionCount = sessions.length;
      scope.assertCurrent('initializeFromDisk');
      startupTrace.markPhase('session_metadata_list_loaded', {
        remote,
        source: traceSource,
        metadataListTraceId,
        sessionCount,
      });

      const { stateMachineManager } = await import('../state-machine');

      const { models, defaultModels } = await this.loadSessionMetadataModelConfig();

      const processSession = async (metadata: any) => {
        try {
          if (!isPublishedHistoryRecord(metadata)) return;
          logPersistedDispatchMetadataOverlap(metadata, 'metadata-list');
          scope.assertCurrent('initializeFromDiskSession');
          const existingSession = this.state.sessions.get(metadata.sessionId);
          if (existingSession) {
            return;
          }
          // Skip archived sessions - they are managed in the settings page
          if (metadata.status === 'archived') {
            return;
          }

          stateMachineManager.getOrCreate(metadata.sessionId);

          let maxContextTokens = 128128;
          if (metadata.modelName) {
            const model = models.find((m: any) => m.name === metadata.modelName || m.id === metadata.modelName);
            if (model?.context_window) {
              maxContextTokens = model.context_window;
            }
          }

          if (maxContextTokens === 128128) {
            const primaryModelId = defaultModels?.primary;

            if (primaryModelId) {
              const primaryModel = models.find((m: any) => m.id === primaryModelId);
              if (primaryModel?.context_window) {
                maxContextTokens = primaryModel.context_window;
              }
            }
          }

          const legacyRecords = legacySessionWorkspaceCandidates();
          const workspaceId = metadata.workspaceId ?? resolveLegacySessionWorkspace({
          workspacePath: metadata.workspacePath || workspacePath,
          projectWorkspacePath: metadata.projectWorkspacePath,
          remoteConnectionId, remoteSshHost,
        }, legacyRecords)?.id;
        const projectWorkspaceId = metadata.projectWorkspaceId ?? resolveLegacySessionWorkspace({
          workspacePath: metadata.projectWorkspacePath || workspacePath, remoteConnectionId, remoteSshHost,
        }, legacyRecords)?.id;
        const relationship = deriveSessionRelationshipFromMetadata(metadata);
          const lastFinishedAt = deriveLastFinishedAtFromMetadata(metadata);
          const titleState = deriveSessionTitleStateFromMetadata(metadata);
          const hasDynamicDefaultTitle = titleState.titleSource === 'i18n';
          const remoteScope = persistedSessionRemoteScope(
            metadata,
            remoteConnectionId,
            remoteSshHost,
          );
          const persistedCurrentContextUsage = persistedCurrentContextUsageValue(metadata);

          this.setState(prev => {
            if (!scope.isCurrent() || prev.sessions.has(metadata.sessionId)) {
              return prev;
            }

            const restoredAgentType = resolveRestoredAgentType(metadata.agentType);
            const restoredCurrentTokenUsage = isAcpAgentType(restoredAgentType)
              ? undefined
              : deriveRestoredCurrentTokenUsage(persistedCurrentContextUsage);

            const session: Session = {
              sessionId: metadata.sessionId,
              workspaceId, projectWorkspaceId,
              title: titleState.title,
              titleSource: titleState.titleSource,
              titleI18nKey: titleState.titleI18nKey,
              titleI18nParams: titleState.titleI18nParams,
              titleStatus: hasDynamicDefaultTitle ? undefined : 'generated',
              dialogTurns: [],
              status: 'idle',
              persistedStatus: metadata.status,
              persistedTurnCount: metadata.turnCount,
              importedSource: metadata.customMetadata?.importedFrom,
              externalHistory: externalHistoryFromMetadata(metadata.customMetadata),
              externalBranchOf: metadata.customMetadata?.externalBranchOf,
              config: {
                agentType: restoredAgentType,
                modelName: metadata.modelName,
              workspaceId, projectWorkspaceId,
                workspacePath: metadata.workspacePath || workspacePath,
                projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
                executionTarget: metadata.executionTarget,
              },
              createdAt: metadata.createdAt,
              lastActiveAt: metadata.lastActiveAt,
              lastFinishedAt,
              error: null,
              isHistorical: true,
              historyState: 'metadata-only',
              todos: (metadata as any).todos || [],
              maxContextTokens,
              currentTokenUsage: restoredCurrentTokenUsage,
              mode: restoredAgentType,
              lastUserDialogMode: metadata.lastUserDialogAgentType,
              lastSubmittedMode: metadata.lastSubmittedAgentType,
              workspacePath: (metadata as any).workspacePath || workspacePath,
              projectWorkspacePath: metadata.projectWorkspacePath || workspacePath,
              remoteConnectionId: remoteScope.remoteConnectionId,
              remoteSshHost: remoteScope.remoteSshHost,
              workspaceHostname: metadata.workspaceHostname,
              parentSessionId: relationship.parentSessionId,
              sessionKind: relationship.sessionKind,
              parentToolCallId: relationship.parentToolCallId,
              subagentType: relationship.subagentType,
              continuationPolicy: relationship.continuationPolicy,
              btwThreads: [],
              btwOrigin: relationship.btwOrigin,
              hasUnreadCompletion: metadata.unreadCompletion,
              unreadCompletionReceipt: persistedUnreadReceipt(metadata),
              needsUserAttention: metadata.needsUserAttention,
              deepReviewRunManifest: metadata.deepReviewRunManifest,
              reviewTargetEvidence: metadata.reviewTargetEvidence,
              isTransient: false,
            };

            const newSessions = new Map(prev.sessions);
            newSessions.set(metadata.sessionId, session);

            return {
              ...prev,
              sessions: newSessions,
            };
          });
        } catch (error) {
          if (isSurfaceChangedError(error)) {
            throw error;
          }
          log.warn('Failed to process persisted session metadata', {
            sessionId: metadata?.sessionId,
            error,
          });
        }
      };

      this.beginStateBatch();
      try {
        await Promise.all(sessions.map(processSession));
      } finally {
        this.endStateBatch(scope);
      }
      this.loadedMetadataWorkspaces.add(this.getMetadataListRequestKey(workspaceId));
      startupTrace.markPhase('session_metadata_list_end', {
        remote,
        source: traceSource,
        metadataListTraceId,
        sessionCount,
        durationMs: elapsedMs(traceStartedAt),
      });
      return true;
    } catch (error) {
      startupTrace.markPhase('session_metadata_list_failed', {
        remote,
        source: traceSource,
        metadataListTraceId,
        sessionCount,
        durationMs: elapsedMs(traceStartedAt),
      });
      if (isSurfaceChangedError(error)) {
        log.debug('Abandoned a session metadata list after a device surface switch', {
          workspacePath,
          source: traceSource,
        });
        return false;
      }
      log.error('Failed to load persisted sessions', error);
      return false;
    }
  }

  public setSessionHistoryState(sessionId: string, historyState: SessionHistoryState): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || session.historyState === historyState) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        historyState,
      });

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  public setSessionContextRestoreState(
    sessionId: string,
    contextRestoreState: SessionContextRestoreState
  ): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session || session.contextRestoreState === contextRestoreState) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        contextRestoreState,
      });

      return {
        ...prev,
        sessions: newSessions,
      };
    });
  }

  /** A reader recovery always reads the owning host; it never starts a dialog turn. */
  public async synchronizeSessionHistory(sessionId: string, shouldApply?: () => boolean): Promise<PeerSessionSnapshotRefreshResult> {
    const session = this.state.sessions.get(sessionId);
    if (session?.config.dispatchJobId) {
      throw new Error('Detached history synchronization requires the target event replay and cannot use controller storage');
    }
    const result = await this.refreshPeerSessionSnapshot(sessionId, {
      requireActiveSession: true,
      shouldApply,
      shouldReplayRuntimeSnapshot: () => false,
      synchronizeHistoryCatalog: true,
    });
    if (!result.applied && shouldApply?.() !== false && this.state.sessions.get(sessionId) !== session) {
      throw new Error('Session history changed during source synchronization');
    }
    return result;
  }

  /**
   * Reconcile the active Peer Device session with a small authoritative
   * snapshot from the host.
   *
   * Peer agentic events remain the primary low-latency path. This snapshot is
   * the recovery path for a controller that attached after lifecycle events,
   * or for a DeviceEvent gap (the relay stream has no ACK/replay contract).
   */
  public async refreshPeerSessionSnapshot(
    sessionId: string,
    options?: {
      requireActiveSession?: boolean;
      shouldApply?: () => boolean;
      shouldReplayRuntimeSnapshot?: (snapshot: SessionRuntimeEventSnapshot) => boolean;
      /** Explicit recovery accepts a new host revision even if its previews are incomplete. */
      synchronizeHistoryCatalog?: boolean;
    },
  ): Promise<PeerSessionSnapshotRefreshResult> {
    const scope = getActiveSurfaceScope();
    const interactionEventVersion = liveSessionInteractionStore.captureEventVersion(
      scope.surfaceId,
    );
    const initialSession = this.state.sessions.get(sessionId);
    if (!initialSession) {
      return {
        applied: false,
        backendState: 'Unknown',
      };
    }

    const restored = await agentAPI.restoreSessionView(
      sessionId,
      this.sessionHistoryWorkspaceId(sessionId),
      `peer-refresh-${sessionId.slice(0, 8)}`,
      undefined,
      PEER_SESSION_REFRESH_TAIL_TURN_COUNT,
    );
    // This snapshot describes the device it was read from; reconciling it into
    // the surface that is rendered now would merge two devices' turns.
    scope.assertCurrent('refreshPeerSessionSnapshot');
    if (isAcpFlowSession(initialSession) && restored.executionProjection !== 'acp'
      && isRuntimeSessionProjectionStale(scope.surfaceId, sessionId)) {
      this.setSessionHistoryState(sessionId, 'failed');
      throw new Error('ACP execution recovery is not supported by this host');
    }
    if (restored.interactionSnapshot?.sessionId === sessionId) {
      liveSessionInteractionStore.reconcilePermissionSnapshot(
        scope.surfaceId,
        sessionId,
        restored.interactionSnapshot.permissions,
        interactionEventVersion,
      );
    }
    const backendActive = isBackendSessionActivelyProcessing(restored.session.state);
    const persistTailTurnId = restored.turns[restored.turns.length - 1]?.turnId;
    const runtimeEventSnapshot = coerceRuntimeEventSnapshot(
      restored.runtimeEventSnapshot,
      sessionId,
      backendActive,
      persistTailTurnId,
      restored.executionProjection,
    );
    const activeTurnId = backendActive
      ? runtimeEventSnapshot?.activeTurnId ?? persistTailTurnId
      : undefined;
    const runtimeEventReplayRequired = runtimeEventSnapshot
      ? options?.shouldReplayRuntimeSnapshot?.(runtimeEventSnapshot) ?? true
      : false;
    const runtimeReplaySnapshot = runtimeEventReplayRequired
      ? runtimeEventSnapshot
      : undefined;
    const snapshotTurns = this.convertToDialogTurns(restored.turns, { activeTurnId }).map(turn =>
      runtimeReplaySnapshot && turn.id === runtimeReplaySnapshot.activeTurnId
        ? asRuntimeReplayTurn(turn)
        : turn
    );
    const pendingUserQuestions =
      restored.interactionSnapshot?.sessionId === sessionId
        ? restored.interactionSnapshot.userQuestions
        : undefined;
    let applied = false;
    let pendingQuestionSnapshotApplied = false;

    this.setState(prev => {
      if (
        options?.shouldApply?.() === false ||
        (
          options?.requireActiveSession !== false &&
          prev.activeSessionId !== sessionId
        )
      ) {
        return prev;
      }

      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }
      const persistMergeSafe = session === initialSession;
      // A live event racing this read can only have written the Turn the Host
      // is executing. Turns the Host reports settled are unaffected by that
      // race, and skipping them left a Turn truncated when a remote controller
      // started the next Turn while this window rendered another device.
      const adoptSettledTurns = (turns: DialogTurn[]): DialogTurn[] => {
        let adopted = turns;
        for (const snapshotTurn of snapshotTurns) {
          if (snapshotTurn.id === activeTurnId || !isSettledTurnStatus(snapshotTurn.status)) {
            continue;
          }
          const index = adopted.findIndex(turn => turn.id === snapshotTurn.id);
          if (
            index === -1 ||
            adopted[index] === snapshotTurn ||
            !persistedReadMayReplaceTurn(
              sessionId,
              adopted[index],
              snapshotTurn,
              activeTurnId,
              Boolean(runtimeEventSnapshot),
              true,
            )
          ) {
            continue;
          }
          if (adopted === turns) {
            adopted = [...turns];
          }
          adopted[index] = preserveLiveTurnMetrics(adopted[index], snapshotTurn);
        }
        return adopted;
      };

      // A live event or hydrate won the race while HostInvoke was in flight.
      // Persisted-turn merge is then unsafe for the executing Turn, but a
      // required Runtime replay still needs an empty current-Turn shell —
      // hiding the journal used to leave in-progress tool cards frozen.
      if (!persistMergeSafe && !runtimeReplaySnapshot) {
        const adoptedTurns = adoptSettledTurns(session.dialogTurns);
        if (adoptedTurns === session.dialogTurns) {
          return prev;
        }
        return {
          ...prev,
          sessions: new Map(prev.sessions).set(sessionId, {
            ...session,
            dialogTurns: adoptedTurns,
          }),
        };
      }

      if (!persistMergeSafe && runtimeReplaySnapshot) {
        const replayTurnId = runtimeReplaySnapshot.activeTurnId;
        if (!replayTurnId) {
          return prev;
        }
        const mergedTurns = adoptSettledTurns(session.dialogTurns).slice();
        const existingIndex = mergedTurns.findIndex(turn => turn.id === replayTurnId);
        if (existingIndex === -1) {
          const shell = snapshotTurns.find(turn => turn.id === replayTurnId);
          if (!shell) {
            return prev;
          }
          mergedTurns.push(shell);
        } else {
          mergedTurns[existingIndex] = asRuntimeReplayTurn(mergedTurns[existingIndex]);
        }
        const newSessions = new Map(prev.sessions);
        newSessions.set(sessionId, {
          ...session,
          dialogTurns: mergedTurns,
          isHistorical: false,
          historyState: 'ready',
        });
        applied = true;
        return {
          ...prev,
          sessions: newSessions,
        };
      }

      let mergedTurns = [...session.dialogTurns];
      let turnsChanged = false;
      for (const snapshotTurn of snapshotTurns) {
        const existingIndex = mergedTurns.findIndex(turn => turn.id === snapshotTurn.id);
        // The Runtime journal replay *is* the runtime writer, so it always
        // establishes its own active Turn.
        const isRuntimeReplayTurn = Boolean(runtimeReplaySnapshot)
          && snapshotTurn.id === runtimeReplaySnapshot?.activeTurnId;
        if (existingIndex === -1) {
          mergedTurns.push(snapshotTurn);
          turnsChanged = true;
        } else if (
          isRuntimeReplayTurn
          || persistedReadMayReplaceTurn(
            sessionId,
            mergedTurns[existingIndex],
            snapshotTurn,
            activeTurnId,
            Boolean(runtimeEventSnapshot),
            true,
          )
        ) {
          mergedTurns[existingIndex] = isRuntimeReplayTurn
            ? snapshotTurn
            : preserveLiveTurnMetrics(mergedTurns[existingIndex], snapshotTurn);
          turnsChanged = true;
        }
      }

      mergedTurns.sort(compareDialogTurnOrder);
      if (!runtimeReplaySnapshot) {
        const previousQuestionRevision = this.userQuestionSnapshotRevisions.get(sessionId) ?? -1;
        const questionReconciliation = reconcilePendingUserQuestionSnapshot(
          mergedTurns,
          pendingUserQuestions,
          previousQuestionRevision,
        );
        if (questionReconciliation.changed) {
          mergedTurns = questionReconciliation.turns;
          turnsChanged = true;
        }
        if (questionReconciliation.revisionApplied && pendingUserQuestions) {
          pendingQuestionSnapshotApplied = true;
          this.userQuestionSnapshotRevisions.set(
            sessionId,
            pendingUserQuestions.revision,
          );
        }
      }
      const turnCatalog = restored.turnCatalog?.sessionId === sessionId
        ? options?.synchronizeHistoryCatalog
          && session.turnCatalog?.revision !== restored.turnCatalog.revision
          ? restored.turnCatalog
          : selectPreferredTurnCatalog(session.turnCatalog, restored.turnCatalog)
        : session.turnCatalog;
      const restoredAgentType = resolveRestoredAgentType(
        restored.session.agentType, session.mode, session.config.agentType,
      );
      const currentTokenUsage = reconcileRestoreViewCurrentTokenUsage(
        session.currentTokenUsage,
        restored.currentContextUsage,
        mergedTurns,
        restoredAgentType,
        snapshotTurns,
      );
      if (
        !turnsChanged
        && turnCatalog === session.turnCatalog
        && restoredAgentType === session.mode
        && restoredAgentType === session.config.agentType
        && currentTokenUsage === session.currentTokenUsage
      ) {
        return prev;
      }

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, {
        ...session,
        dialogTurns: mergedTurns,
        isHistorical: false,
        historyState: 'ready',
        contextRestoreState:
          session.contextRestoreState === 'ready'
            ? 'ready'
            : restored.contextRestoreState,
        isPartial: session.isPartial === true,
        loadedTurnCount: Math.max(session.loadedTurnCount ?? 0, mergedTurns.length),
        totalTurnCount: Math.max(
          session.totalTurnCount ?? 0,
          restored.totalTurnCount ?? restored.session.turnCount,
          mergedTurns.length,
        ),
        turnCatalog,
        config: {
          ...session.config,
          agentType: restoredAgentType,
          ...(restored.session.modelName
            ? { modelName: restored.session.modelName }
            : {}),
          ...(restored.session.reasoningPreset !== undefined
            ? { reasoningPreset: restored.session.reasoningPreset?.trim() || undefined }
            : {}),
        },
        mode: restoredAgentType,
        lastUserDialogMode:
          restored.session.lastUserDialogAgentType || session.lastUserDialogMode,
        lastSubmittedMode:
          restored.session.lastSubmittedAgentType ?? session.lastSubmittedMode,
        currentTokenUsage,
      });
      applied = true;

      return {
        ...prev,
        sessions: newSessions,
      };
    });

    if (pendingQuestionSnapshotApplied && pendingUserQuestions) {
      askUserQuestionDraftStore.getState().reconcilePendingTools(
        scope.surfaceId,
        sessionId,
        pendingUserQuestions.questions.map(question => question.toolId),
      );
    }

    if (applied) {
      this.seedSessionHistoryLoadedRanges(sessionId, 'initial-tail');
    }

    const latestTurn = snapshotTurns[snapshotTurns.length - 1];
    return {
      applied,
      backendState: restored.session.state,
      latestTurnId: latestTurn?.id,
      latestTurnStatus: latestTurn?.status,
      ...(pendingUserQuestions && scope.isCurrent()
        ? { pendingUserQuestions }
        : {}),
      ...(runtimeEventSnapshot && scope.isCurrent()
        ? {
            runtimeEventSnapshot,
            runtimeEventReplayRequired,
          }
        : {}),
    };
  }

  /**
   * Repair one terminal Turn from the host's canonical persisted record.
   *
   * Runtime chunks are optimized for latency and can be lost while a window is
   * suspended or a Peer controller reconnects. Once the Runtime has settled,
   * persistence owns the Turn, so local and device surfaces both perform this
   * small tail read instead of treating the last painted chunk as complete.
   */
  public async reconcileSettledDialogTurn(
    sessionId: string,
    turnId: string,
  ): Promise<boolean> {
    const scope = getActiveSurfaceScope();
    const initialSession = this.state.sessions.get(sessionId);
    const workspacePath = initialSession
      ? sessionProjectWorkspacePath(initialSession)
      : undefined;
    if (!initialSession || !workspacePath) {
      return false;
    }

    const restored = await agentAPI.restoreSessionView(
      sessionId,
      this.sessionHistoryWorkspaceId(sessionId),
      `settled-turn-${turnId.slice(0, 8)}`,
      shouldIncludeInternalSession(initialSession),
      SETTLED_TURN_RECONCILE_TAIL_TURN_COUNT,
    );
    scope.assertCurrent('reconcileSettledDialogTurn');

    const backendActive = isBackendSessionActivelyProcessing(restored.session.state);
    const persistedTailTurnId = restored.turns[restored.turns.length - 1]?.turnId;
    const runtimeSnapshot = coerceRuntimeEventSnapshot(
      restored.runtimeEventSnapshot,
      sessionId,
      backendActive,
      persistedTailTurnId,
      restored.executionProjection,
    );
    const hostExecutingTurnId = backendActive
      ? runtimeSnapshot?.activeTurnId ?? persistedTailTurnId
      : undefined;
    if (hostExecutingTurnId === turnId) {
      return false;
    }

    const incoming = this.convertToDialogTurns(restored.turns)
      .find(turn => turn.id === turnId);
    if (
      !incoming
      || !['completed', 'cancelled', 'error'].includes(incoming.status)
    ) {
      return false;
    }

    let applied = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }
      const turnIndex = session.dialogTurns.findIndex(turn => turn.id === turnId);
      if (turnIndex < 0) {
        return prev;
      }
      const current = session.dialogTurns[turnIndex];
      const reconciled = preserveLiveTurnMetrics(
        current,
        preserveClientDerivedDisplayItems(current, incoming),
      );
      if (
        !['completed', 'cancelled', 'error'].includes(current.status)
        || !persistedReadMayReplaceTurn(
          sessionId,
          current,
          reconciled,
          hostExecutingTurnId,
          Boolean(runtimeSnapshot),
          true,
        )
      ) {
        return prev;
      }

      const dialogTurns = [...session.dialogTurns];
      dialogTurns[turnIndex] = {
        ...current,
        ...reconciled,
        tokenUsage: reconciled.tokenUsage ?? current.tokenUsage,
        success: reconciled.success ?? current.success,
        finishReason: reconciled.finishReason ?? current.finishReason,
        hasFinalResponse: reconciled.hasFinalResponse ?? current.hasFinalResponse,
        publishedFigures: mergePublishedFigures(
          current.publishedFigures,
          reconciled.publishedFigures,
        ),
      };
      const sessions = new Map(prev.sessions);
      sessions.set(sessionId, {
        ...session,
        dialogTurns,
      });
      applied = true;
      return {
        ...prev,
        sessions,
      };
    });

    return applied;
  }

  /** Empty the current Turn so journal replay cannot overlap a persist checkpoint. */
  public prepareRuntimeTurnReplay(sessionId: string, turnId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }
      const index = session.dialogTurns.findIndex(turn => turn.id === turnId);
      if (index === -1) {
        return prev;
      }
      const dialogTurns = [...session.dialogTurns];
      dialogTurns[index] = asRuntimeReplayTurn(dialogTurns[index]);
      const sessions = new Map(prev.sessions);
      sessions.set(sessionId, {
        ...session,
        dialogTurns,
      });
      return {
        ...prev,
        sessions,
      };
    });
  }

  /** Reconcile blocking user questions after Runtime event replay. */
  public reconcilePendingUserQuestions(
    sessionId: string,
    pendingUserQuestions: PendingUserQuestionSnapshot | undefined,
  ): boolean {
    const surfaceId = getActiveSurfaceId();
    let applied = false;
    let pendingQuestionSnapshotApplied = false;
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }
      const previousRevision = this.userQuestionSnapshotRevisions.get(sessionId) ?? -1;
      const reconciliation = reconcilePendingUserQuestionSnapshot(
        session.dialogTurns,
        pendingUserQuestions,
        previousRevision,
      );
      if (reconciliation.revisionApplied && pendingUserQuestions) {
        pendingQuestionSnapshotApplied = true;
        this.userQuestionSnapshotRevisions.set(sessionId, pendingUserQuestions.revision);
      }
      if (!reconciliation.changed) {
        applied = reconciliation.revisionApplied;
        return prev;
      }
      const sessions = new Map(prev.sessions);
      sessions.set(sessionId, {
        ...session,
        dialogTurns: reconciliation.turns,
      });
      applied = true;
      return { ...prev, sessions };
    });
    if (pendingQuestionSnapshotApplied && pendingUserQuestions) {
      askUserQuestionDraftStore.getState().reconcilePendingTools(
        surfaceId,
        sessionId,
        pendingUserQuestions.questions.map(question => question.toolId),
      );
    }
    return applied;
  }

  /**
   * Lazy load session history (convert historical data to FlowChat format)
   */
  public async loadSessionHistory(
    sessionId: string,
    options?: {
      limit?: number;
      includeInternal?: boolean;
      deferFullHistoryUntilActive?: boolean;
      /** Retain a speculative last-Turn read without loading older history. */
      retainInactiveTail?: boolean;
      /** A background source refresh must not replace a view after drafting starts. */
      shouldApply?: () => boolean;
    }
  ): Promise<void> {
    const traceStartedAt = nowMs();
    const initialSession = this.state.sessions.get(sessionId);
    const includeInternal = options?.includeInternal
      ?? (shouldIncludeInternalSession(initialSession) || undefined);
    const prewarmStillApplies = (): boolean => {
      if (options?.retainInactiveTail !== true) return true;
      const session = this.state.sessions.get(sessionId);
      return session?.isHistorical === true
        && session.dialogTurns === initialSession?.dialogTurns
        && session.config === initialSession?.config
        && session.workspaceId === initialSession?.workspaceId
        && session.remoteConnectionId === initialSession?.remoteConnectionId
        && session.remoteSshHost === initialSession?.remoteSshHost;
    };
    const remoteConnectionId = initialSession?.remoteConnectionId;
    const remoteSshHost = initialSession?.remoteSshHost;
    const remote = isRemoteTraceContext(remoteConnectionId, remoteSshHost);
    const sessionTraceId = `${sessionId.slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
    startupTrace.markPhase('historical_session_hydrate_start', {
      remote,
      sessionId,
      sessionTraceId,
    });
    const scope = getActiveSurfaceScope();
    const preserveDispatchObserverProjection = (): boolean => {
      const latestSession = this.state.sessions.get(sessionId);
      if (!dispatchObserverOwnsSession(sessionId, latestSession)) {
        return false;
      }

      // If the observer has already bound the target, make its ownership
      // explicit. If only the durable job index is present, leave the metadata
      // placeholder untouched until ensureProjection supplies the full target.
      if (isNonLocalDispatchTarget(latestSession?.config.dispatchTarget)) {
        this.setState(prev => {
          const session = prev.sessions.get(sessionId);
          if (
            !session
            || !isNonLocalDispatchTarget(session.config.dispatchTarget)
          ) {
            return prev;
          }
          const newSessions = new Map(prev.sessions);
          newSessions.set(sessionId, {
            ...session,
            isHistorical: false,
            historyState: 'ready',
            contextRestoreState: 'ready',
            isPartial: false,
            loadedTurnCount: canonicalSessionTurns(session).length,
            totalTurnCount: projectedSessionTurnCount(session),
          });
          return { ...prev, sessions: newSessions };
        });
      }
      return true;
    };
    const finishDispatchObserverSkip = (stage: 'initial' | 'late' | 'failed'): void => {
      startupTrace.markPhase('historical_session_hydrate_end', {
        remote,
        sessionId,
        sessionTraceId,
        skipped: true,
        reason: 'dispatch-observer-owned',
        stage,
        durationMs: elapsedMs(traceStartedAt),
      });
    };
    if (preserveDispatchObserverProjection()) {
      finishDispatchObserverSkip('initial');
      return;
    }
    if (scope.surfaceId !== 'local') {
      if (isUnmaterializedSessionDraft(initialSession)) return;
      if (initialSession?.externalHistory?.mode === 'follow') {
        // Relay history has its own cursor/version contract. Until it can pin
        // immutable source snapshots, do not silently project a stale source.
        this.setSessionHistoryState(sessionId, 'failed');
        throw new Error(i18nService.t('flow-chat:externalHistory.unsupportedSurface'));
      }
      // An open subscription is already the live owner and announces no second
      // first page; marking it hydrating again would block submission until
      // an unrelated stream restart happened to report ready.
      const open = this.activeSurface.relaySessionHistory.has(sessionId)
        && initialSession?.historyState === 'ready';
      if (!open) this.setSessionHistoryState(sessionId, 'hydrating');
      await this.loadRelaySessionHistory(sessionId);
      scope.assertCurrent('load relay session history');
      startupTrace.markPhase('historical_session_hydrate_end', {
        remote: true, sessionId, sessionTraceId, surfaceId: scope.surfaceId,
        turnCount: this.state.sessions.get(sessionId)?.dialogTurns.length ?? 0,
        durationMs: elapsedMs(traceStartedAt),
      });
      return;
    }
    const suppressInitialHydratingState =
      !remote &&
      options?.deferFullHistoryUntilActive === true &&
      this.state.activeSessionId === sessionId &&
      initialSession?.isHistorical === true &&
      initialSession.historyState === 'metadata-only';
    let hydratingStateNotified = false;
    const notifyHydratingState = (): void => {
      if (options?.shouldApply || options?.retainInactiveTail) return;
      if (suppressInitialHydratingState) {
        return;
      }
      if (hydratingStateNotified) {
        return;
      }
      hydratingStateNotified = true;
      this.setSessionHistoryState(sessionId, 'hydrating');
    };

    try {
      const existingSession = this.state.sessions.get(sessionId);
      const isAcpSession = existingSession?.mode?.startsWith('acp:') ||
        existingSession?.config.agentType?.startsWith('acp:');
      let turns: DialogTurnData[] | undefined;
      let restoredSessionInfo: AgentSessionInfo | undefined;
      let contextRestoreState: SessionContextRestoreState = 'ready';
      let restoredHistoryPartial = false;
      let restoredLoadedTurnCount: number | undefined;
      let restoredTotalTurnCount: number | undefined;
      let restoredTurnCatalog: SessionTurnCatalog | undefined;
      let restoredTiming: SessionViewRestoreTiming | undefined;
      let restoredCurrentContextUsage: SessionContextUsage | null | undefined;
      let restoredRuntimeEventSnapshot: SessionRuntimeEventSnapshot | undefined;

      const stateMachineManagerPromise = import('../state-machine');
      {
        const restoreStartedAt = nowMs();
        startupTrace.markPhase('historical_session_restore_start', {
          remote,
          sessionId,
          sessionTraceId,
        });
        try {
          const restoreSessionViewSupportKey = restoreCommandSupportKey(
            'restore_session_view',
            remoteConnectionId,
            remoteSshHost
          );
          const restoreSessionWithTurnsSupportKey = restoreCommandSupportKey(
            'restore_session_with_turns',
            remoteConnectionId,
            remoteSshHost
          );
          const restoreWithTurnsOrSession = async (): Promise<void> => {
            if (
              typeof agentAPI.restoreSessionWithTurns === 'function' &&
              !this.unsupportedRestoreCommands.has(restoreSessionWithTurnsSupportKey)
            ) {
              try {
                const restoredPromise = agentAPI.restoreSessionWithTurns(
                  sessionId,
                  this.sessionHistoryWorkspaceId(sessionId),
                  sessionTraceId,
                  includeInternal,
                );
                notifyHydratingState();
                const restored = await restoredPromise;
                restoredSessionInfo = restored.session;
                turns = restored.turns;
                contextRestoreState = 'ready';
                return;
              } catch (error) {
                if (!isUnsupportedTauriCommandError(error, 'restore_session_with_turns')) {
                  throw error;
                }
                this.unsupportedRestoreCommands.add(restoreSessionWithTurnsSupportKey);
                startupTrace.markPhase('historical_session_restore_fallback', {
                  remote,
                  sessionId,
                  sessionTraceId,
                  from: 'restore_session_with_turns',
                  to: 'restore_session',
                  reason: 'unsupported-command',
                });
              }
            }

            const restoredSessionPromise = agentAPI.restoreSession(
              sessionId,
              this.sessionHistoryWorkspaceId(sessionId),
              sessionTraceId,
              includeInternal,
            );
            notifyHydratingState();
            restoredSessionInfo = await restoredSessionPromise;
            contextRestoreState = 'ready';
          };

          if (
            typeof agentAPI.restoreSessionView === 'function' &&
            !this.unsupportedRestoreCommands.has(restoreSessionViewSupportKey)
          ) {
            try {
              const restoredPromise = agentAPI.restoreSessionView(
                sessionId,
                this.sessionHistoryWorkspaceId(sessionId),
                sessionTraceId,
                includeInternal,
                historicalSessionInitialTailTurnCount(remote),
              );
              notifyHydratingState();
              const restored = await restoredPromise;
              // Older hosts have only a native Runtime snapshot, which is
              // not an execution fact for an ACP prompt. Keep their existing
              // persisted-history fallback instead of treating it as idle.
              if (!isAcpSession || restored.executionProjection === 'acp') {
                restoredSessionInfo = restored.session;
                turns = restored.turns;
                contextRestoreState =
                  restored.contextRestoreState === 'ready' ? 'ready' : 'pending';
                restoredHistoryPartial = restored.isPartial === true;
                restoredLoadedTurnCount = restored.loadedTurnCount;
                restoredTotalTurnCount = restored.totalTurnCount;
                restoredTurnCatalog = restored.turnCatalog?.sessionId === sessionId
                  ? restored.turnCatalog
                  : undefined;
                restoredTiming = restored.timings;
                restoredCurrentContextUsage = restored.currentContextUsage;
                restoredRuntimeEventSnapshot = coerceRuntimeEventSnapshot(
                  restored.runtimeEventSnapshot,
                  sessionId,
                  isBackendSessionActivelyProcessing(restored.session.state),
                  restored.turns[restored.turns.length - 1]?.turnId,
                  restored.executionProjection,
                );
              }
            } catch (error) {
              if (!isUnsupportedTauriCommandError(error, 'restore_session_view')) {
                throw error;
              }
              this.unsupportedRestoreCommands.add(restoreSessionViewSupportKey);
              startupTrace.markPhase('historical_session_restore_fallback', {
                remote,
                sessionId,
                sessionTraceId,
                from: 'restore_session_view',
                to: 'restore_session_with_turns',
                reason: 'unsupported-command',
              });
              await restoreWithTurnsOrSession();
            }
          } else {
            await restoreWithTurnsOrSession();
          }
          startupTrace.markPhase('historical_session_restore_end', {
            remote,
            sessionId,
            sessionTraceId,
            turnCount: Array.isArray(turns) ? turns.length : 0,
            loadedTurnCount: restoredLoadedTurnCount,
            totalTurnCount: restoredTotalTurnCount,
            isPartial: restoredHistoryPartial,
            contextRestoreState,
            ...sessionViewRestoreTimingTraceFields(restoredTiming),
            durationMs: elapsedMs(restoreStartedAt),
          });
        } catch (error) {
          if (isSurfaceChangedError(error)) {
            throw error;
          }
          if (isSessionRestoreTransportError(error)) {
            throw error;
          }
          contextRestoreState = 'pending';
          startupTrace.markPhase('historical_session_restore_failed', {
            remote,
            sessionId,
            sessionTraceId,
            durationMs: elapsedMs(restoreStartedAt),
          });
          log.warn('Backend session restore failed (may be new session)', { sessionId, error });
        }
      }
      
      if (!turns) {
        notifyHydratingState();
        const turnsLoadStartedAt = nowMs();
        startupTrace.markPhase('historical_session_turns_load_start', {
          remote,
          sessionId,
          sessionTraceId,
        });
        const { sessionAPI } = await import('@/infrastructure/api/service-api/SessionAPI');
        turns = await sessionAPI.loadSessionTurns(sessionId, this.sessionHistoryWorkspaceId(sessionId), options?.limit);
        startupTrace.markPhase('historical_session_turns_load_end', {
          remote,
          sessionId,
          sessionTraceId,
          turnCount: Array.isArray(turns) ? turns.length : 0,
          durationMs: elapsedMs(turnsLoadStartedAt),
        });
      }
      const stateMachineModule = await stateMachineManagerPromise;
      // Restored turns belong to the device they were read from, and the state
      // machine they are about to drive is shared, so a stale hydrate must stop
      // here rather than commit into whichever surface is rendered now.
      scope.assertCurrent('loadSessionHistory');
      if (!prewarmStillApplies() || (options?.shouldApply && !options.shouldApply())) return;
      // A local restore may have started just before the observer bound this
      // session. Re-check ownership after every restore await and before any
      // commit or state-machine mutation so that late empty history cannot
      // overwrite a reconstructed dispatch transcript.
      if (preserveDispatchObserverProjection()) {
        finishDispatchObserverSkip('late');
        return;
      }
      const { stateMachineManager, SessionExecutionEvent } = stateMachineModule;
      stateMachineManager.getOrCreate(sessionId);
      startupTrace.markPhase('historical_session_turns_loaded', {
        remote,
        sessionId,
        sessionTraceId,
        turnCount: Array.isArray(turns) ? turns.length : 0,
      });

      const skipStaleLocalHydrateCommit =
        !remote &&
        options?.retainInactiveTail !== true &&
        options?.deferFullHistoryUntilActive === true &&
        this.state.activeSessionId !== sessionId;
      if (skipStaleLocalHydrateCommit) {
        this.setState(prev => {
          const session = prev.sessions.get(sessionId);
          if (!session || prev.activeSessionId === sessionId) {
            return prev;
          }

          const newSessions = new Map(prev.sessions);
          newSessions.set(sessionId, {
            ...session,
            historyState: session.isHistorical ? 'metadata-only' : session.historyState,
          });

          return {
            ...prev,
            sessions: newSessions,
          };
        });
        stateMachineManager.reset(sessionId);
        startupTrace.markPhase('historical_session_hydrate_stale_commit_skipped', {
          remote,
          sessionId,
          sessionTraceId,
          loadedTurnCount: restoredLoadedTurnCount,
          totalTurnCount: restoredTotalTurnCount,
          isPartial: restoredHistoryPartial,
          durationMs: elapsedMs(traceStartedAt),
        });
        recordHistorySessionDiagnosticEvent(sessionId, 'store_stale_commit_skipped', {
          remote,
          loadedTurnCount: restoredLoadedTurnCount,
          totalTurnCount: restoredTotalTurnCount,
          isPartial: restoredHistoryPartial,
        });
        startupTrace.markPhase('historical_session_hydrate_end', {
          remote,
          sessionId,
          sessionTraceId,
          skipped: true,
          loadedTurnCount: restoredLoadedTurnCount,
          totalTurnCount: restoredTotalTurnCount,
          isPartial: restoredHistoryPartial,
          durationMs: elapsedMs(traceStartedAt),
        });
        return;
      }
      
      const convertStartedAt = nowMs();
      const activeTurnId = isBackendSessionActivelyProcessing(restoredSessionInfo?.state)
        ? restoredRuntimeEventSnapshot?.activeTurnId ?? turns[turns.length - 1]?.turnId
        : undefined;
      const dialogTurns = this.convertToDialogTurns(turns, { activeTurnId }).map(turn =>
        restoredRuntimeEventSnapshot && turn.id === activeTurnId
          ? asRuntimeReplayTurn(turn)
          : turn
      );
      const restoredLastUserDialogMode =
        restoredSessionInfo?.lastUserDialogAgentType || this.deriveLastUserDialogMode(dialogTurns);
      startupTrace.markPhase('historical_session_convert_end', {
        remote,
        sessionId,
        sessionTraceId,
        turnCount: dialogTurns.length,
        durationMs: elapsedMs(convertStartedAt),
      });
      
      const stateCommitStartedAt = nowMs();
      this.setState(prev => {
        const session = prev.sessions.get(sessionId);
        if (!session) return prev;

        const restoredAgentType = resolveRestoredAgentType(
          restoredSessionInfo?.agentType, session.mode, session.config.agentType,
        );
        const mergedTurns = dialogTurns.map(loaded => {
          const existing = session.dialogTurns.find(turn => turn.id === loaded.id);
          // Disk hydrate is the persisted record, so the same ownership rule
          // applies: it may not overwrite the Turn the runtime stream owns.
          if (
            existing &&
            !persistedReadMayReplaceTurn(
              sessionId,
              existing,
              loaded,
              activeTurnId,
              Boolean(restoredRuntimeEventSnapshot),
              Boolean(restoredSessionInfo?.state),
            )
          ) {
            return existing;
          }
          return existing ? preserveLiveTurnMetrics(existing, loaded) : loaded;
        });

        const updatedSession = {
          ...session,
          dialogTurns: mergedTurns,
          isHistorical: false,
          historyState: 'ready' as const,
          contextRestoreState,
          isPartial: restoredHistoryPartial,
          loadedTurnCount: restoredLoadedTurnCount ?? dialogTurns.length,
          totalTurnCount: restoredTotalTurnCount ?? dialogTurns.length,
          turnCatalog: selectPreferredTurnCatalog(session.turnCatalog, restoredTurnCatalog),
          error: null,
          config: {
            ...session.config,
            agentType: restoredAgentType,
            ...(restoredSessionInfo?.modelName
              ? { modelName: restoredSessionInfo.modelName }
              : {}),
            ...(restoredSessionInfo?.reasoningPreset !== undefined
              ? { reasoningPreset: restoredSessionInfo.reasoningPreset?.trim() || undefined }
              : {}),
          },
          mode: restoredAgentType,
          lastUserDialogMode: restoredLastUserDialogMode,
          lastSubmittedMode:
            restoredSessionInfo?.lastSubmittedAgentType ?? session.lastSubmittedMode,
          currentTokenUsage: reconcileRestoreViewCurrentTokenUsage(
            session.currentTokenUsage,
            restoredCurrentContextUsage,
            mergedTurns,
            restoredAgentType,
          ),
        };
        
        const newSessions = new Map(prev.sessions);
        newSessions.set(sessionId, updatedSession);
        
        return {
          ...prev,
          sessions: newSessions,
        };
      });
      this.seedSessionHistoryLoadedRanges(sessionId, 'initial-tail');
      startupTrace.markPhase('historical_session_state_commit_end', {
        remote,
        sessionId,
        sessionTraceId,
        turnCount: dialogTurns.length,
        totalTurnCount: restoredTotalTurnCount,
        isPartial: restoredHistoryPartial,
        durationMs: elapsedMs(stateCommitStartedAt),
      });
      recordHistorySessionDiagnosticEvent(sessionId, 'store_state_commit_finished', {
        remote,
        dialogTurnCount: dialogTurns.length,
        totalTurnCount: restoredTotalTurnCount,
        isPartial: restoredHistoryPartial,
      });
      markPhaseAfterAnimationFrames(startupTrace, 'historical_session_after_state_commit_frame', {
        remote,
        sessionId,
        sessionTraceId,
        turnCount: dialogTurns.length,
        totalTurnCount: restoredTotalTurnCount,
        isPartial: restoredHistoryPartial,
        durationMs: elapsedMs(traceStartedAt),
      }, {
        frameCount: 2,
      });
      
      // Historical views normally settle to IDLE. When the same process still
      // owns a live turn (notably a Peer Host), keep the controller state
      // machine aligned so subsequent streamed chunks are accepted even though
      // their DialogTurnStarted event happened before the controller attached.
      // An in-flight Runtime attach already owns that machine; resetting here
      // would drop the journal replay and freeze in-progress tool cards.
      if (!isRuntimeSessionAttachmentInFlight(scope.surfaceId, sessionId)) {
        stateMachineManager.reset(sessionId);
        if (activeTurnId) {
          await stateMachineManager.transition(sessionId, SessionExecutionEvent.START, {
            taskId: sessionId,
            dialogTurnId: activeTurnId,
          });
        }
      }
      if (restoredRuntimeEventSnapshot || (activeTurnId && isSurfaceReconcileEnabled())) {
        const { requestPeerSessionRefresh, requestRuntimeProjectionRepair } = await import(
          '../services/flow-chat-manager/PeerSessionRefreshModule'
        );
        scope.assertCurrent('request restored Runtime projection replay');
        if (restoredRuntimeEventSnapshot) {
          // The active Turn above is an empty journal-replay shell. A local
          // reload also needs replay, even if this window never changed device.
          // The stream gap survives a request made before refresh installation.
          requestRuntimeProjectionRepair(sessionId);
        } else {
          requestPeerSessionRefresh(sessionId);
        }
      }
      completeSessionMutationReconciliation(sessionId);
      startupTrace.markPhase('historical_session_hydrate_end', {
        remote,
        sessionId,
        sessionTraceId,
        turnCount: dialogTurns.length,
        totalTurnCount: restoredTotalTurnCount,
        isPartial: restoredHistoryPartial,
        durationMs: elapsedMs(traceStartedAt),
      });
      if (restoredHistoryPartial) {
        const supportsTurnCatalog = restoredTurnCatalog?.sessionId === sessionId;
        const deferFullHistoryUntilActive =
          !remote &&
          options?.deferFullHistoryUntilActive === true &&
          this.state.activeSessionId !== sessionId;
        if (supportsTurnCatalog) {
          startupTrace.markPhase('historical_session_full_hydrate_skipped', {
            remote,
            sessionId,
            sessionTraceId,
            reason: 'turn-catalog-windowing-available',
            loadedTurnCount: dialogTurns.length,
            totalTurnCount: restoredTotalTurnCount,
          });
        } else if (!deferFullHistoryUntilActive) {
          this.scheduleCompleteSessionHistoryLoad({
            sessionId,
            workspaceId: this.sessionHistoryWorkspaceId(sessionId),
            remoteConnectionId,
            remoteSshHost,
            includeInternal,
            requireActiveSession: options?.deferFullHistoryUntilActive === true,
            initialSessionTraceId: sessionTraceId,
            expectedDialogTurnIds: dialogTurns.map(turn => turn.id),
          });
        } else {
          startupTrace.markPhase('historical_session_full_hydrate_deferred', {
            remote,
            sessionId,
            sessionTraceId,
            reason: 'inactive-after-tail-restore',
            loadedTurnCount: dialogTurns.length,
            totalTurnCount: restoredTotalTurnCount,
          });
        }
      }
    } catch (error) {
      if (isSurfaceChangedError(error)) throw error;
      if (!prewarmStillApplies()) return;
      // The same race can fail instead of resolving. Once dispatch owns the
      // session, that stale local failure must not relabel its projection as a
      // failed historical session or surface an irrelevant restore error.
      if (preserveDispatchObserverProjection()) {
        finishDispatchObserverSkip('failed');
        return;
      }
      if (isSurfaceChangedError(error)) {
        // Abandoned, not failed: the session is intact on its own device, and
        // painting `failed` here would do it against another one.
        startupTrace.markPhase('historical_session_hydrate_end', {
          remote,
          sessionId,
          sessionTraceId,
          skipped: true,
          reason: 'device-surface-changed',
          durationMs: elapsedMs(traceStartedAt),
        });
        throw error;
      }
      this.setState(prev => {
        const session = prev.sessions.get(sessionId);
        if (!session) return prev;

        const newSessions = new Map(prev.sessions);
        newSessions.set(sessionId, {
          ...session,
          isHistorical: true,
          historyState: 'failed',
        });

        return {
          ...prev,
          sessions: newSessions,
        };
      });
      startupTrace.markPhase('historical_session_hydrate_failed', {
        remote,
        sessionId,
        sessionTraceId,
        durationMs: elapsedMs(traceStartedAt),
      });
      recordHistorySessionDiagnosticEvent(sessionId, 'store_hydrate_failed', {
        remote,
      });
      log.error('Failed to load session history', { sessionId, error });
      throw error;
    }
  }

  /**
   * Convert DialogTurnData to FlowChat DialogTurn format
   */
  private convertToDialogTurns(
    turns: any[],
    options?: { activeTurnId?: string; sessionId?: string },
  ): DialogTurn[] {
    return convertPersistedTurnsToDialogTurns(turns, {
      activeTurnId: options?.activeTurnId,
      onPersistedTurn: (converted) => {
        this.persistedHistoryTurns.add(converted);
        const ownerSessionId = options?.sessionId ?? converted.sessionId;
        if (ownerSessionId && converted.id) {
          this.markDialogTurnPersisted(ownerSessionId, converted.id);
        }
      },
    });
  }

  public setDialogTurnTodos(sessionId: string, turnId: string, todos: import('../types/flow-chat').TodoItem[]): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        log.warn('Session not found, cannot set turn todos', { sessionId, turnId });
        return prev;
      }

      const turnIndex = session.dialogTurns.findIndex(turn => turn.id === turnId);
      if (turnIndex === -1) {
        log.warn('Dialog turn not found, cannot set turn todos', { sessionId, turnId });
        return prev;
      }

      const updatedTurns = [...session.dialogTurns];
      updatedTurns[turnIndex] = {
        ...updatedTurns[turnIndex],
        todos: [...todos]
      };

      const updatedSession = {
        ...session,
        dialogTurns: updatedTurns,
        lastActiveAt: Date.now()
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  public getDialogTurnTodos(sessionId: string, turnId: string): import('../types/flow-chat').TodoItem[] {
    const session = this.state.sessions.get(sessionId);
    if (!session) return [];

    const turn = session.dialogTurns.find(t => t.id === turnId);
    return turn?.todos || [];
  }
  
  public deleteTodo(sessionId: string, todoId: string): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        log.warn('Session not found, cannot delete todo', { sessionId, todoId });
        return prev;
      }

      const todos = session.todos || [];
      const updatedTodos = todos.filter(t => t.id !== todoId);

      const updatedSession = {
        ...session,
        todos: updatedTodos,
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }

  /**
   * Get all todo items for session (aggregates todos from all DialogTurns)
   * Mainly used by PlannerPanel to display overall progress
   */
  public getTodos(sessionId: string): import('../types/flow-chat').TodoItem[] {
    const session = this.state.sessions.get(sessionId);
    if (!session) return [];
    
    const allTodos: import('../types/flow-chat').TodoItem[] = [];
    session.dialogTurns.forEach(turn => {
      if (turn.todos && turn.todos.length > 0) {
        allTodos.push(...turn.todos);
      }
    });
    
    if (session.todos && session.todos.length > 0) {
      allTodos.push(...session.todos);
    }
    
    return allTodos;
  }

  public setTodos(sessionId: string, todos: import('../types/flow-chat').TodoItem[]): void {
    this.setState(prev => {
      const session = prev.sessions.get(sessionId);
      if (!session) {
        return prev;
      }

      const updatedSession = {
        ...session,
        todos: [...todos],
      };

      const newSessions = new Map(prev.sessions);
      newSessions.set(sessionId, updatedSession);

      return {
        ...prev,
        sessions: newSessions
      };
    });
  }
}

export const flowChatStore = FlowChatStore.getInstance();

export { mergeModelRoundAttemptDiagnostics } from './streaming/roundAttempts';
export { isBackendSessionActivelyProcessing } from './streaming/streamReconciliation';
