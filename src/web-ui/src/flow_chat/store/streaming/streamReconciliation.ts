/**
 * Live-stream turn reconciliation for the FlowChat projection.
 *
 * Pure module: compares a persisted/host snapshot with the client-painted
 * projection, normalizes live statuses, rebuilds blocking user-question cards
 * from the Runtime mailbox, and decides whether a read may replace a Turn.
 * Extracted from FlowChatStore (Milestone 3A); the store owns state, this
 * module owns the write-arbitration rules.
 */

import type {
  AnyFlowItem,
  DialogTurn,
  FlowToolItem,
  ModelRound,
  SessionConfig,
} from '../../types/flow-chat';
import { reconcileInteractionAttemptItems } from './roundAttempts';
import type { PendingUserQuestionSnapshot, SessionRuntimeEventSnapshot } from '@/infrastructure/api/service-api/AgentAPI';
import { adoptHostSettledTurn, persistedMayWriteTurn } from '../../session-stream/SessionStream';
import { normalizeRecoveredRoundStatus } from '../../utils/dialogTurnStability';
import { projectUserQuestionTiming } from '../../utils/userQuestionTiming';
import { mergePublishedFigures } from '@/tools/visualize/writeSnapshot';
export function dispatchTerminalTurnStatus(
  state: NonNullable<SessionConfig['dispatchJobState']>,
): 'completed' | 'cancelled' | 'error' | null {
  if (state === 'succeeded') return 'completed';
  if (state === 'cancelled') return 'cancelled';
  if (state === 'failed') return 'error';
  return null;
}

export function isBackendSessionActivelyProcessing(state: unknown): boolean {
  if (typeof state !== 'string') {
    return false;
  }

  const normalized = state.trim().toLowerCase();
  return normalized === 'processing' ||
    normalized.startsWith('processing ') ||
    normalized.startsWith('processing {') ||
    normalized === 'waitingfortoolresponse' ||
    normalized === 'paused';
}

export function normalizeLiveTurnStatus(status: unknown): DialogTurn['status'] {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  switch (normalized) {
    case 'pending':
      return 'pending';
    case 'image_analyzing':
      return 'image_analyzing';
    case 'finishing':
      return 'finishing';
    case 'cancelling':
      return 'cancelling';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'error':
      return 'error';
    case 'inprogress':
    case 'processing':
    default:
      return 'processing';
  }
}

export function normalizeLiveRoundStatus(
  status: unknown,
  parentTurnStatus: DialogTurn['status'],
): ModelRound['status'] {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  switch (normalized) {
    case 'pending':
      return 'pending';
    case 'streaming':
    case 'inprogress':
    case 'running':
      return 'streaming';
    case 'pending_confirmation':
      return 'pending_confirmation';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'rejected':
      return 'rejected';
    case 'error':
      return 'error';
    default:
      return parentTurnStatus === 'processing' || parentTurnStatus === 'pending'
        ? 'streaming'
        : normalizeRecoveredRoundStatus(status, parentTurnStatus);
  }
}

export function normalizeLiveItemStatus(
  status: unknown,
  fallback: AnyFlowItem['status'],
): AnyFlowItem['status'] {
  const normalized = typeof status === 'string' ? status.trim().toLowerCase() : '';
  switch (normalized) {
    case 'pending':
    case 'queued':
    case 'waiting':
    case 'preparing':
    case 'running':
    case 'streaming':
    case 'receiving':
    case 'completed':
    case 'cancelled':
    case 'rejected':
    case 'error':
    case 'analyzing':
    case 'pending_confirmation':
    case 'confirmed':
      return normalized;
    case 'starting':
      return 'preparing';
    default:
      return fallback;
  }
}

export function compareDialogTurnOrder(left: DialogTurn, right: DialogTurn): number {
  const leftStorageIndex = left.storageTurnIndex ?? left.backendTurnIndex;
  const rightStorageIndex = right.storageTurnIndex ?? right.backendTurnIndex;
  if (
    typeof leftStorageIndex === 'number' &&
    typeof rightStorageIndex === 'number' &&
    leftStorageIndex !== rightStorageIndex
  ) {
    return leftStorageIndex - rightStorageIndex;
  }
  return left.startTime - right.startTime;
}

export function runningStatusRank(status: string | undefined): number {
  switch (status) {
    case 'pending':
    case 'queued':
    case 'waiting':
    case 'preparing':
      return 0;
    case 'processing':
    case 'running':
    case 'streaming':
    case 'receiving':
    case 'analyzing':
      return 1;
    case 'pending_confirmation':
    case 'confirmed':
    case 'finishing':
    case 'cancelling':
      return 2;
    case 'completed':
    case 'cancelled':
    case 'rejected':
    case 'error':
      return 3;
    default:
      return 0;
  }
}

export function substantiveRoundItems(round: ModelRound): AnyFlowItem[] {
  return round.items;
}

export type RunningStreamItem = AnyFlowItem & {
  type: 'text' | 'thinking';
  content: string;
};

export function streamProgressEntries(round: ModelRound): Map<string, RunningStreamItem> {
  const entries = new Map<string, RunningStreamItem>();
  const ordinals: Record<'text' | 'thinking', number> = {
    text: 0,
    thinking: 0,
  };

  for (const item of substantiveRoundItems(round)) {
    if (item.type !== 'text' && item.type !== 'thinking') {
      continue;
    }
    const ordinal = ordinals[item.type]++;
    const attempt =
      item.attemptId ||
      (typeof item.attemptIndex === 'number' ? `index:${item.attemptIndex}` : 'default');
    entries.set(`${item.type}:${attempt}:${ordinal}`, item as RunningStreamItem);
  }

  return entries;
}

export function toolProgressEntries(round: ModelRound): Map<string, FlowToolItem> {
  const entries = new Map<string, FlowToolItem>();
  for (const item of substantiveRoundItems(round)) {
    if (item.type !== 'tool') {
      continue;
    }
    const tool = item as FlowToolItem;
    entries.set(tool.toolCall?.id || tool.id, tool);
  }
  return entries;
}

/**
 * Accept an active persisted snapshot only when it is provably ahead of the
 * controller projection. Peer text-item ids are generated independently on
 * each device, so progress is compared by round/type/attempt/ordinal and
 * content prefix instead of item id.
 */
export function isRunningSnapshotForwardProgress(
  current: DialogTurn,
  snapshot: DialogTurn,
): boolean {
  if (current.id !== snapshot.id) {
    return false;
  }

  let advanced =
    runningStatusRank(snapshot.status) > runningStatusRank(current.status) ||
    snapshot.modelRounds.length > current.modelRounds.length;

  for (const currentRound of current.modelRounds) {
    const snapshotRound = snapshot.modelRounds.find(round => round.id === currentRound.id);
    if (!snapshotRound) {
      return false;
    }
    if (runningStatusRank(snapshotRound.status) < runningStatusRank(currentRound.status)) {
      return false;
    }
    if (runningStatusRank(snapshotRound.status) > runningStatusRank(currentRound.status)) {
      advanced = true;
    }

    const currentStreams = streamProgressEntries(currentRound);
    const snapshotStreams = streamProgressEntries(snapshotRound);
    for (const [key, currentItem] of currentStreams) {
      const snapshotItem = snapshotStreams.get(key);
      if (!snapshotItem || !snapshotItem.content.startsWith(currentItem.content)) {
        return false;
      }
      if (snapshotItem.content.length > currentItem.content.length) {
        advanced = true;
      }
    }
    if (snapshotStreams.size > currentStreams.size) {
      advanced = true;
    }

    const currentTools = toolProgressEntries(currentRound);
    const snapshotTools = toolProgressEntries(snapshotRound);
    for (const [key, currentTool] of currentTools) {
      const snapshotTool = snapshotTools.get(key);
      if (
        !snapshotTool ||
        runningStatusRank(snapshotTool.status) < runningStatusRank(currentTool.status) ||
        (currentTool.toolResult && !snapshotTool.toolResult)
      ) {
        return false;
      }
      if (
        runningStatusRank(snapshotTool.status) > runningStatusRank(currentTool.status) ||
        (!currentTool.toolResult && Boolean(snapshotTool.toolResult))
      ) {
        advanced = true;
      }
    }
    if (snapshotTools.size > currentTools.size) {
      advanced = true;
    }
  }

  return advanced;
}

/**
 * Whether replacing `current` with `snapshot` would erase projected content.
 *
 * Reconciliation repairs a projection; it must never gut one. The wholesale
 * replace path exists so a settled turn can adopt the host's authoritative
 * copy, and it skips the forward-progress comparator to do that. But a turn
 * carries its identity and user message independently of its rounds, so a
 * windowed or not-yet-checkpointed snapshot can name the same turn while
 * carrying none of its work. Replacing then leaves the user prompt on screen
 * with the entire response gone.
 *
 * This is reachable on any surface, and guaranteed right after a device-surface
 * switch: the rebuilt projection has no state machines, so every turn reads as
 * idle and every snapshot qualifies for replacement.
 */
export function snapshotDropsProjectedTurnContent(
  current: DialogTurn,
  snapshot: DialogTurn,
): boolean {
  if (snapshot.modelRounds.length < current.modelRounds.length) {
    return true;
  }

  for (const currentRound of current.modelRounds) {
    const snapshotRound = snapshot.modelRounds.find(round => round.id === currentRound.id);
    if (!snapshotRound) {
      return true;
    }
    const currentStreams = streamProgressEntries(currentRound);
    const snapshotStreams = streamProgressEntries(snapshotRound);
    for (const [key, currentItem] of currentStreams) {
      const snapshotItem = snapshotStreams.get(key);
      // The same text/thinking item can still be only an earlier checkpoint
      // prefix. Item counts alone therefore do not make replacement lossless.
      if (!snapshotItem || !snapshotItem.content.startsWith(currentItem.content)) {
        return true;
      }
    }

    const currentTools = toolProgressEntries(currentRound);
    const snapshotTools = toolProgressEntries(snapshotRound);
    for (const [key, currentTool] of currentTools) {
      const snapshotTool = snapshotTools.get(key);
      if (!snapshotTool || (currentTool.toolResult && !snapshotTool.toolResult)) {
        return true;
      }
    }
  }

  return false;
}

const SETTLED_TURN_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'error']);

export function isSettledTurnStatus(status: string | undefined): boolean {
  return status !== undefined && SETTLED_TURN_STATUSES.has(status);
}

/** Representation-neutral text: live chunks coalesce newlines, the record does not. */
export function comparableStreamText(content: string | undefined): string {
  return (content ?? '').replace(/\s+/g, ' ').trim();
}

export function supersededAttemptKeys(round: ModelRound): Set<string> {
  const keys = new Set<string>();
  for (const attempt of round.attempts ?? []) {
    if (attempt.status === 'superseded') {
      keys.add(`id:${attempt.id}`);
      keys.add(`index:${attempt.index}`);
    }
  }
  return keys;
}

export function belongsToSupersededAttempt(item: AnyFlowItem, superseded: Set<string>): boolean {
  if (superseded.size === 0) {
    return false;
  }
  return (item.attemptId !== undefined && superseded.has(`id:${item.attemptId}`))
    || (typeof item.attemptIndex === 'number' && superseded.has(`index:${item.attemptIndex}`));
}

/**
 * Whether persisted round text accounts for what a live item painted. Live
 * delivery is best-effort under load: chunks can be lost from the middle of a
 * stream, leaving painted text with holes that is no longer a substring of the
 * record. Its characters still appear in the record in order, while a record
 * missing the round's later work cannot contain text painted beyond it.
 */
export function paintedStreamTextIsCovered(settled: string, painted: string): boolean {
  if (settled.includes(painted)) return true;
  if (painted.length > settled.length) return false;
  let next = 0;
  for (let index = 0; index < settled.length && next < painted.length; index += 1) {
    if (settled.charCodeAt(index) === painted.charCodeAt(next)) next += 1;
  }
  return next === painted.length;
}

/**
 * Whether a settled persisted Turn carries everything the projection painted.
 *
 * The persisted record of a settled Turn is built by the Runtime, while the
 * projection was built by this client from live chunks. The two describe the
 * same content in different shapes: attempt metadata is only partially
 * persisted, live text coalesces newlines, and segment boundaries can differ.
 * Comparing by `(type, attempt, ordinal)` keys therefore rejected complete
 * records, which left a Turn truncated forever once its live tail was missed
 * (regression: 2026-11-02, surface switch during a running Turn).
 *
 * This check is deliberately shape-neutral. It still refuses a read that names
 * the Turn without its work: a missing round, a missing tool or tool result, or
 * painted text the record does not contain.
 */
export function settledReadCoversProjectedTurn(
  current: DialogTurn,
  settled: DialogTurn,
): boolean {
  if (settled.modelRounds.length < current.modelRounds.length) {
    return false;
  }

  for (const currentRound of current.modelRounds) {
    const settledRound = settled.modelRounds.find(round => round.id === currentRound.id);
    if (!settledRound) {
      return false;
    }

    const superseded = supersededAttemptKeys(currentRound);
    const settledItems = settledRound.items;
    const settledText: Record<'text' | 'thinking', string> = {
      text: comparableStreamText(
        settledItems.filter(item => item.type === 'text')
          .map(item => (item as RunningStreamItem).content).join(' '),
      ),
      thinking: comparableStreamText(
        settledItems.filter(item => item.type === 'thinking')
          .map(item => (item as RunningStreamItem).content).join(' '),
      ),
    };
    const settledTools = toolProgressEntries(settledRound);

    for (const item of currentRound.items) {
      if (belongsToSupersededAttempt(item, superseded)) {
        continue;
      }
      if (item.type === 'text' || item.type === 'thinking') {
        const painted = comparableStreamText((item as RunningStreamItem).content);
        if (painted && !paintedStreamTextIsCovered(settledText[item.type], painted)) {
          return false;
        }
        continue;
      }
      if (item.type === 'tool') {
        const tool = item as FlowToolItem;
        if (tool.id.startsWith('plan-display-')) {
          continue;
        }
        const settledTool = settledTools.get(tool.toolCall?.id || tool.id);
        if (!settledTool || (tool.toolResult && !settledTool.toolResult)) {
          return false;
        }
      }
    }
  }

  return true;
}

export function preserveClientDerivedDisplayItems(
  current: DialogTurn,
  persisted: DialogTurn,
): DialogTurn {
  let changed = false;
  const modelRounds = persisted.modelRounds.map(persistedRound => {
    const currentRound = current.modelRounds.find(round => round.id === persistedRound.id);
    if (!currentRound) {
      return persistedRound;
    }
    const persistedIds = new Set(persistedRound.items.map(item => item.id));
    const derivedItems = currentRound.items.filter(item =>
      item.type === 'tool'
      && item.id.startsWith('plan-display-')
      && !persistedIds.has(item.id),
    );
    if (derivedItems.length === 0) {
      return persistedRound;
    }
    changed = true;
    return {
      ...persistedRound,
      items: [...persistedRound.items, ...derivedItems],
    };
  });

  return changed ? { ...persisted, modelRounds } : persisted;
}

export const ROUND_TIMING_KEYS = [
  'firstChunkMs',
  'firstVisibleOutputMs',
  'streamDurationMs',
  'ttftMs',
  'attemptCount',
] as const;

/**
 * Keep live metrics that an older host's settled checkpoint lacks.
 *
 * Hosts that predate journal-carried round timing rebuild the last round of a
 * Turn without it (duration persisted as 0), because their completion write
 * usually lands before this client's checkpoint of that event. Adopting such a
 * record would erase the TTFT and output rate this window already measured.
 */
export function preserveLiveTurnMetrics(current: DialogTurn, persisted: DialogTurn): DialogTurn {
  let changed = false;
  const modelRounds = persisted.modelRounds.map(persistedRound => {
    const currentRound = current.modelRounds.find(round => round.id === persistedRound.id);
    if (!currentRound) {
      return persistedRound;
    }
    const patch: Partial<ModelRound> = {};
    const isMeasured = (durationMs?: number) => typeof durationMs === 'number' && durationMs > 0;
    if (!isMeasured(persistedRound.durationMs) && isMeasured(currentRound.durationMs)) {
      patch.durationMs = currentRound.durationMs;
    }
    for (const key of ROUND_TIMING_KEYS) {
      if (persistedRound[key] === undefined && currentRound[key] !== undefined) {
        patch[key] = currentRound[key];
      }
    }
    if (Object.keys(patch).length === 0) {
      return persistedRound;
    }
    changed = true;
    return { ...persistedRound, ...patch };
  });

  // Usage is cumulative within one Turn. Older hosts finish its content and
  // timing while retaining a checkpoint from an earlier model request. Keep a
  // more complete live aggregate intact; adding the two would double-count.
  const tokenUsage = current.tokenUsage && (
    !persisted.tokenUsage
    || current.tokenUsage.totalTokens > persisted.tokenUsage.totalTokens
  ) ? current.tokenUsage : persisted.tokenUsage;
  const publishedFigures = mergePublishedFigures(
    current.publishedFigures,
    persisted.publishedFigures,
  );
  return changed || tokenUsage !== persisted.tokenUsage || publishedFigures !== persisted.publishedFigures
    ? { ...persisted, modelRounds, tokenUsage, publishedFigures }
    : persisted;
}

/**
 * Whether a persisted-record read may replace the Turn already projected.
 *
 * Contract 2 of docs/architecture/session-projection.md: the runtime stream
 * owns an executing Turn, so its persisted copy — deliberately stored idle so a
 * restart never revives work, and therefore lagging and shaped like a finished
 * Turn — must not be painted over it. Doing so left a controller showing less
 * of a Turn than the Host, and showing it as finished while the Host was still
 * streaming (regression: 2026-08-17).
 *
 * Those two symptoms together are the signature. Missing token usage is not
 * part of it: a provider that returns no usage stats produces the same empty
 * field on a perfectly healthy Turn.
 *
 * Two cases keep a content comparison, and both are places the contract does
 * not yet reach:
 *
 * - An older Host serves no runtime projection at all. With no runtime stream
 *   to own the Turn, its checkpoint is the only progress there is, so forward
 *   progress is still admitted.
 * - A settled Turn belongs to the persisted record, but a windowed or
 *   not-yet-checkpointed read can name a Turn while carrying none of its work.
 *   A history read carries no position for content it omitted, so "does this
 *   write lose content" is still the only question available. This guard is
 *   deletable once a read reports its own completeness.
 *
 * A Host that reports its own state settles the ownership question for a Turn
 * it is not executing: the Runtime commits the terminal record before it leaves
 * the processing state, so a terminal record read alongside that state is the
 * settled Turn. Local stream ownership cannot veto it — a stream that missed the
 * terminal event (the window was rendering another device) still believes the
 * Turn is executing, and deferring to that belief froze the Turn at whatever
 * the last delivered chunk painted.
 */
export function persistedReadMayReplaceTurn(
  sessionId: string,
  projected: DialogTurn,
  incoming: DialogTurn,
  hostExecutingTurnId: string | undefined,
  hostServesRuntimeProjection: boolean,
  hostStateKnown = false,
): boolean {
  if (
    hostStateKnown &&
    incoming.id !== hostExecutingTurnId &&
    isSettledTurnStatus(incoming.status)
  ) {
    if (!settledReadCoversProjectedTurn(projected, incoming)) {
      return false;
    }
    adoptHostSettledTurn(sessionId, incoming.id);
    return true;
  }
  if (!persistedMayWriteTurn(sessionId, incoming.id, hostExecutingTurnId)) {
    return (
      !hostServesRuntimeProjection &&
      isRunningSnapshotForwardProgress(projected, incoming)
    );
  }
  return !snapshotDropsProjectedTurnContent(projected, incoming);
}

/** Empty current-Turn shell so Runtime journal replay cannot overlap a persist checkpoint. */
export function asRuntimeReplayTurn(turn: DialogTurn): DialogTurn {
  return {
    ...turn,
    modelRounds: [],
    status: 'pending',
    endTime: undefined,
    error: undefined,
    errorDetail: undefined,
    success: undefined,
    finishReason: undefined,
    hasFinalResponse: undefined,
    recovery: undefined,
  };
}

export function coerceRuntimeEventSnapshot(
  snapshot: SessionRuntimeEventSnapshot | null | undefined,
  sessionId: string,
  backendActive: boolean,
  fallbackActiveTurnId?: string,
  executionProjection?: 'acp',
): SessionRuntimeEventSnapshot | undefined {
  if (
    (!backendActive && executionProjection !== 'acp') ||
    snapshot?.sessionId !== sessionId ||
    typeof snapshot.streamId !== 'string' ||
    !snapshot.streamId ||
    !Number.isSafeInteger(snapshot.cursor) ||
    !Array.isArray(snapshot.events)
  ) {
    return undefined;
  }
  const activeTurnId = snapshot.activeTurnId || fallbackActiveTurnId;
  if (!activeTurnId) {
    return undefined;
  }
  if (snapshot.activeTurnId && snapshot.activeTurnId !== activeTurnId) {
    return undefined;
  }
  return snapshot.activeTurnId
    ? snapshot
    : { ...snapshot, activeTurnId };
}

export interface PendingUserQuestionReconcileResult {
  turns: DialogTurn[];
  changed: boolean;
  revisionApplied: boolean;
}

/**
 * Rebuild the user-input card from the Runtime mailbox, independently of the
 * persisted Turn checkpoint. A running Tool can wait indefinitely, so its
 * push event is not recoverable by waiting for Turn completion.
 */
export function reconcilePendingUserQuestionSnapshot(
  turns: DialogTurn[],
  snapshot: PendingUserQuestionSnapshot | undefined,
  previousRevision: number,
): PendingUserQuestionReconcileResult {
  if (
    !snapshot ||
    !Number.isFinite(snapshot.revision) ||
    snapshot.revision < previousRevision
  ) {
    return { turns, changed: false, revisionApplied: false };
  }

  const nextTurns = turns.map(turn => ({
    ...turn,
    modelRounds: turn.modelRounds.map(round => ({
      ...round,
      items: [...round.items],
    })),
  }));
  const pendingIds = new Set(snapshot.questions.map(question => question.toolId));
  let changed = false;
  let fullyApplied = true;

  // Remove only cards that this reconciliation path previously marked as
  // mailbox projections. An existing live/persisted item is marked only while
  // the Runtime says it is pending; after that, the mailbox is authoritative
  // for whether the blocking card should remain.
  for (const turn of nextTurns) {
    for (const round of turn.modelRounds) {
      const retained: AnyFlowItem[] = [];
      for (const item of round.items) {
        if (item.type !== 'tool') {
          retained.push(item);
          continue;
        }
        const tool = item as FlowToolItem;
        if (tool._runtimeInteractionProjection?.kind !== 'user_question') {
          retained.push(tool);
          continue;
        }
        const toolId = tool.toolCall?.id || tool.id;
        if (pendingIds.has(toolId)) {
          retained.push(tool);
          continue;
        }
        if (tool.toolResult || runningStatusRank(tool.status) >= 3) {
          const { _runtimeInteractionProjection: _projection, ...settledTool } = tool;
          retained.push(settledTool as FlowToolItem);
          changed = true;
          continue;
        }
        changed = true;
      }
      if (retained.length !== round.items.length) {
        round.items = retained;
      } else if (retained.some((item, index) => item !== round.items[index])) {
        round.items = retained;
      }
    }
  }

  for (const pending of snapshot.questions) {
    if (!pending || pending.sessionId === '') {
      continue;
    }
    const turn = pending.dialogTurnId
      ? nextTurns.find(candidate => candidate.id === pending.dialogTurnId)
      : nextTurns[nextTurns.length - 1];
    if (!turn || turn.sessionId !== pending.sessionId) {
      // Tail restore should always contain the active Turn. If it does not,
      // leave the revision uncommitted so the next reconciliation retries
      // after that Turn is available instead of losing the mailbox entry.
      fullyApplied = false;
      continue;
    }

    let targetRound = turn.modelRounds.find(round =>
      round.items.some(item =>
        item.type === 'tool' &&
        ((item as FlowToolItem).toolCall?.id === pending.toolId || item.id === pending.toolId)
      )
    );
    if (!targetRound && pending.modelRoundId) {
      targetRound = turn.modelRounds.find(round => round.id === pending.modelRoundId);
    }
    if (!targetRound) {
      targetRound = turn.modelRounds[turn.modelRounds.length - 1];
    }
    if (!targetRound) {
      targetRound = {
        id: pending.modelRoundId || `runtime-interaction-${pending.toolId}`,
        index: 0,
        items: [],
        isStreaming: true,
        isComplete: false,
        status: 'streaming',
        startTime: pending.registeredAtMs,
      };
      turn.modelRounds.push(targetRound);
      changed = true;
    }

    const existingIndex = targetRound.items.findIndex(item =>
      item.type === 'tool' &&
      ((item as FlowToolItem).toolCall?.id === pending.toolId || item.id === pending.toolId)
    );
    const existing = existingIndex >= 0
      ? targetRound.items[existingIndex] as FlowToolItem
      : undefined;
    const alreadyProjected =
      existing?._runtimeInteractionProjection?.revision === snapshot.revision &&
      existing.status === 'waiting' &&
      existing.toolName === 'AskUserQuestion' &&
      existing.isParamsStreaming === false &&
      existing.toolResult === undefined;
    if (!alreadyProjected) {
      const projected: FlowToolItem = {
        ...(existing || {
          id: pending.toolId,
          type: 'tool',
          timestamp: pending.registeredAtMs,
          requiresConfirmation: false,
        }),
        id: pending.toolId,
        type: 'tool',
        toolName: 'AskUserQuestion',
        userQuestionWait: projectUserQuestionTiming(pending.questions, pending.interactionStarted === true),
        toolCall: {
          id: pending.toolId,
          input: pending.questions,
        },
        toolResult: undefined,
        status: 'waiting',
        isParamsStreaming: false,
        startTime: existing?.startTime ?? pending.registeredAtMs,
        endTime: undefined,
        _runtimeInteractionProjection: {
          kind: 'user_question',
          revision: snapshot.revision,
        },
      };
      if (existingIndex >= 0) {
        targetRound.items[existingIndex] = projected;
      } else {
        targetRound.items.push(projected);
      }
      changed = true;
    }

    if (
      targetRound.status !== 'streaming' ||
      targetRound.isComplete ||
      !targetRound.isStreaming
    ) {
      targetRound.status = 'streaming';
      targetRound.isComplete = false;
      targetRound.isStreaming = true;
      changed = true;
    }
    if (turn.status !== 'processing') {
      turn.status = 'processing';
      changed = true;
    }
  }

  for (const turn of nextTurns) {
    turn.modelRounds = turn.modelRounds.map(round => {
      const reconciled = reconcileInteractionAttemptItems(round);
      changed ||= reconciled !== round;
      return reconciled;
    });
  }

  return {
    turns: changed ? nextTurns : turns,
    changed,
    revisionApplied: fullyApplied,
  };
}

/** Keep mailbox edits in the attempt owner used by rendering and later stream writes. */
