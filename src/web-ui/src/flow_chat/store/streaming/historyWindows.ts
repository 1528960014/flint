/**
 * Session-history window math and hydrate scheduling.
 *
 * Pure module: ordinal-interval algebra for loaded turn ranges, presentation
 * window selection, turn-catalog preference, and idle-time hydrate scheduling.
 * Extracted from FlowChatStore (Milestone 3A).
 */

import { surfaceScopedKey, getActiveSurfaceId, type DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import { canonicalAgentId } from '@/shared/agents/identity';
import { firstNonEmptyString } from './sessionProjection';
import type { FullHistoryHydrationReleaseOptions } from '../storeTypes';
import type {
  ActiveTurnRenderRange,
  DialogTurn,
  LoadedTurnRange,
} from '../../types/flow-chat';
import type { SessionTurnCatalog } from '@/shared/types/session-history';
import type { SessionViewRestoreTiming } from '@/infrastructure/api/service-api/AgentAPI';

/** Presentation budgets shared with the store constants (turns per rendered window). */
const SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET = 48;
const SESSION_HISTORY_PRESENTATION_HARD_TURN_BUDGET = 64;
const SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT = 16;
const SESSION_TURN_WINDOW_DEFAULT_BEFORE = 4;
const HISTORICAL_SESSION_FULL_HISTORY_IDLE_TIMEOUT_MS = 1500;
const HISTORICAL_SESSION_FULL_HISTORY_FIRST_PAINT_TIMEOUT_MS = 2500;
const HISTORICAL_SESSION_INITIAL_REMOTE_TAIL_TURN_COUNT = 1;
const HISTORICAL_SESSION_INITIAL_LOCAL_TAIL_TURN_COUNT = 1;

export interface OrdinalInterval {
  startOrdinal: number;
  endOrdinalExclusive: number;
}
export function areStringArraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function selectPreferredTurnCatalog(
  current: SessionTurnCatalog | undefined,
  restored: SessionTurnCatalog | undefined,
): SessionTurnCatalog | undefined {
  if (!restored) {
    return current;
  }
  if (!current) {
    return restored;
  }
  if (current.complete && !restored.complete) {
    return current;
  }
  if (
    current.revision === restored.revision
    && current.complete === restored.complete
    && current.totalTurnCount === restored.totalTurnCount
  ) {
    return current;
  }
  return restored;
}

export function truncateTurnCatalog(
  catalog: SessionTurnCatalog,
  endOrdinalExclusive: number,
  revision: string,
): SessionTurnCatalog {
  return {
    ...catalog,
    revision,
    totalTurnCount: endOrdinalExclusive,
    entries: catalog.entries
      .filter(entry => entry.ordinal < endOrdinalExclusive)
      .map(entry => ({ ...entry })),
  };
}

export function mergeLoadedTurnRanges(
  ranges: readonly LoadedTurnRange[],
  incoming: LoadedTurnRange,
): LoadedTurnRange[] {
  const sorted = [...ranges, incoming]
    .filter(range =>
      range.startOrdinal >= 0
      && range.endOrdinalExclusive > range.startOrdinal
      && range.turns.length === range.endOrdinalExclusive - range.startOrdinal
    )
    .sort((left, right) =>
      left.startOrdinal - right.startOrdinal
      || left.endOrdinalExclusive - right.endOrdinalExclusive
      || left.lastAccessedAt - right.lastAccessedAt
    );
  const merged: LoadedTurnRange[] = [];

  for (const range of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || range.startOrdinal > previous.endOrdinalExclusive) {
      merged.push({ ...range, turns: [...range.turns] });
      continue;
    }

    const startOrdinal = previous.startOrdinal;
    const endOrdinalExclusive = Math.max(
      previous.endOrdinalExclusive,
      range.endOrdinalExclusive,
    );
    const turnsByOrdinal = new Map<number, DialogTurn>();
    previous.turns.forEach((turn, index) => {
      turnsByOrdinal.set(previous.startOrdinal + index, turn);
    });
    range.turns.forEach((turn, index) => {
      turnsByOrdinal.set(range.startOrdinal + index, turn);
    });
    const turns: DialogTurn[] = [];
    for (let ordinal = startOrdinal; ordinal < endOrdinalExclusive; ordinal += 1) {
      const turn = turnsByOrdinal.get(ordinal);
      if (!turn) {
        break;
      }
      turns.push(turn);
    }
    if (turns.length !== endOrdinalExclusive - startOrdinal) {
      merged.push({ ...range, turns: [...range.turns] });
      continue;
    }

    merged[merged.length - 1] = {
      startOrdinal,
      endOrdinalExclusive,
      turns,
      lastAccessedAt: Math.max(previous.lastAccessedAt, range.lastAccessedAt),
      source:
        range.lastAccessedAt >= previous.lastAccessedAt
          ? range.source
          : previous.source,
    };
  }

  return merged;
}

export function sliceLoadedTurnRange(
  range: LoadedTurnRange,
  startOrdinal: number,
  endOrdinalExclusive: number,
): DialogTurn[] | null {
  if (
    startOrdinal < range.startOrdinal
    || endOrdinalExclusive > range.endOrdinalExclusive
    || endOrdinalExclusive <= startOrdinal
  ) {
    return null;
  }

  const turns = range.turns.slice(
    startOrdinal - range.startOrdinal,
    endOrdinalExclusive - range.startOrdinal,
  );
  return turns.length === endOrdinalExclusive - startOrdinal ? turns : null;
}

export function mergeOrdinalIntervals(intervals: readonly OrdinalInterval[]): OrdinalInterval[] {
  const sorted = intervals
    .filter(interval => interval.endOrdinalExclusive > interval.startOrdinal)
    .map(interval => ({ ...interval }))
    .sort((left, right) =>
      left.startOrdinal - right.startOrdinal
      || left.endOrdinalExclusive - right.endOrdinalExclusive
    );
  const merged: OrdinalInterval[] = [];

  for (const interval of sorted) {
    const previous = merged[merged.length - 1];
    if (!previous || interval.startOrdinal > previous.endOrdinalExclusive) {
      merged.push(interval);
      continue;
    }
    previous.endOrdinalExclusive = Math.max(
      previous.endOrdinalExclusive,
      interval.endOrdinalExclusive,
    );
  }

  return merged;
}

export function ordinalIsInIntervals(
  ordinal: number,
  intervals: readonly OrdinalInterval[],
): boolean {
  return intervals.some(interval =>
    interval.startOrdinal <= ordinal && interval.endOrdinalExclusive > ordinal
  );
}

export function ordinalDistanceFromIntervals(
  ordinal: number,
  intervals: readonly OrdinalInterval[],
): number {
  if (intervals.length === 0) {
    return Number.MAX_SAFE_INTEGER;
  }

  let distance = Number.MAX_SAFE_INTEGER;
  for (const interval of intervals) {
    if (ordinal < interval.startOrdinal) {
      distance = Math.min(distance, interval.startOrdinal - ordinal);
    } else if (ordinal >= interval.endOrdinalExclusive) {
      distance = Math.min(distance, ordinal - interval.endOrdinalExclusive + 1);
    } else {
      return 0;
    }
  }
  return distance;
}

export function subtractOrdinalIntervals(
  interval: OrdinalInterval,
  exclusions: readonly OrdinalInterval[],
): OrdinalInterval[] {
  const remaining: OrdinalInterval[] = [];
  let cursor = interval.startOrdinal;

  for (const exclusion of exclusions) {
    if (exclusion.endOrdinalExclusive <= cursor) {
      continue;
    }
    if (exclusion.startOrdinal >= interval.endOrdinalExclusive) {
      break;
    }
    if (exclusion.startOrdinal > cursor) {
      remaining.push({
        startOrdinal: cursor,
        endOrdinalExclusive: Math.min(exclusion.startOrdinal, interval.endOrdinalExclusive),
      });
    }
    cursor = Math.max(cursor, exclusion.endOrdinalExclusive);
    if (cursor >= interval.endOrdinalExclusive) {
      break;
    }
  }

  if (cursor < interval.endOrdinalExclusive) {
    remaining.push({
      startOrdinal: cursor,
      endOrdinalExclusive: interval.endOrdinalExclusive,
    });
  }
  return remaining;
}

export function selectTargetHistoryPresentationRange(
  range: LoadedTurnRange,
  targetOrdinal: number,
): { startOrdinal: number; endOrdinalExclusive: number } {
  if (range.endOrdinalExclusive - range.startOrdinal <= SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET) {
    return {
      startOrdinal: range.startOrdinal,
      endOrdinalExclusive: range.endOrdinalExclusive,
    };
  }

  const beforeBudget = Math.min(
    SESSION_TURN_WINDOW_DEFAULT_BEFORE,
    SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET - 1,
  );
  let startOrdinal = Math.max(range.startOrdinal, targetOrdinal - beforeBudget);
  const endOrdinalExclusive = Math.min(
    range.endOrdinalExclusive,
    startOrdinal + SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET,
  );
  startOrdinal = Math.max(
    range.startOrdinal,
    endOrdinalExclusive - SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET,
  );

  return { startOrdinal, endOrdinalExclusive };
}

export function selectExtendedHistoryPresentationRange(
  loadedRange: LoadedTurnRange,
  activeRange: ActiveTurnRenderRange,
  direction: SessionHistoryWindowDirection,
): { startOrdinal: number; endOrdinalExclusive: number } {
  let startOrdinal = activeRange.startOrdinal;
  let endOrdinalExclusive = activeRange.endOrdinalExclusive;

  if (direction === 'before') {
    startOrdinal = Math.max(
      loadedRange.startOrdinal,
      activeRange.startOrdinal - SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT,
    );
  } else {
    endOrdinalExclusive = Math.min(
      loadedRange.endOrdinalExclusive,
      activeRange.endOrdinalExclusive + SESSION_HISTORY_PRESENTATION_PREFETCH_TURN_COUNT,
    );
  }

  if (endOrdinalExclusive - startOrdinal <= SESSION_HISTORY_PRESENTATION_HARD_TURN_BUDGET) {
    return { startOrdinal, endOrdinalExclusive };
  }

  if (direction === 'before') {
    endOrdinalExclusive = Math.min(
      loadedRange.endOrdinalExclusive,
      startOrdinal + SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET,
    );
  } else {
    startOrdinal = Math.max(
      loadedRange.startOrdinal,
      endOrdinalExclusive - SESSION_HISTORY_PRESENTATION_SOFT_TURN_BUDGET,
    );
  }

  return { startOrdinal, endOrdinalExclusive };
}

export function startsWithStringArray(values: string[], prefix: string[]): boolean {
  return values.length >= prefix.length && prefix.every((value, index) => values[index] === value);
}

export function scheduleHistoricalSessionFullHydrate(callback: () => void): () => void {
  let cancelled = false;
  const run = () => {
    if (cancelled) {
      return;
    }
    callback();
  };

  const requestIdleCallback = (globalThis as {
    requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  }).requestIdleCallback;
  const cancelIdleCallback = (globalThis as {
    cancelIdleCallback?: (handle: number) => void;
  }).cancelIdleCallback;

  if (typeof requestIdleCallback === 'function') {
    const handle = requestIdleCallback(run, {
      timeout: HISTORICAL_SESSION_FULL_HISTORY_IDLE_TIMEOUT_MS,
    });
    return () => {
      cancelled = true;
      cancelIdleCallback?.(handle);
    };
  }

  const timer = globalThis.setTimeout(run, HISTORICAL_SESSION_FULL_HISTORY_IDLE_TIMEOUT_MS);
  return () => {
    cancelled = true;
    globalThis.clearTimeout(timer);
  };
}

export function scheduleLocalHistoricalSessionFullHydrate(
  callback: (reason: 'initial_paint' | 'timeout' | 'explicit') => void,
): {
  cancel: () => void;
  releaseAfterInitialPaint: (options?: FullHistoryHydrationReleaseOptions) => void;
} {
  let cancelled = false;
  let started = false;
  let cancelIdle: (() => void) | undefined;
  const timeout = globalThis.setTimeout(
    () => start('timeout'),
    HISTORICAL_SESSION_FULL_HISTORY_FIRST_PAINT_TIMEOUT_MS,
  );

  function start(reason: 'initial_paint' | 'timeout' | 'explicit') {
    if (cancelled || started) {
      return;
    }

    started = true;
    globalThis.clearTimeout(timeout);
    cancelIdle = scheduleHistoricalSessionFullHydrate(() => callback(reason));
  }

  return {
    cancel: () => {
      cancelled = true;
      globalThis.clearTimeout(timeout);
      cancelIdle?.();
    },
    releaseAfterInitialPaint: (options?: FullHistoryHydrationReleaseOptions) => {
      if (options?.immediate === true) {
        start('explicit');
        return;
      }
      if (started || cancelled) {
        return;
      }
      start('initial_paint');
    },
  };
}

export function historicalSessionInitialTailTurnCount(remote: boolean): number {
  return remote
    ? HISTORICAL_SESSION_INITIAL_REMOTE_TAIL_TURN_COUNT
    : HISTORICAL_SESSION_INITIAL_LOCAL_TAIL_TURN_COUNT;
}

export function sessionViewRestoreTimingTraceFields(
  timing: SessionViewRestoreTiming | undefined,
): Record<string, unknown> {
  if (!timing) {
    return {};
  }

  return {
    restoreResolveStorageDurationMs: timing.resolveStoragePathDurationMs,
    restoreVisibilityMetadataDurationMs: timing.visibilityMetadataDurationMs,
    restoreLoadSessionWithTurnsDurationMs: timing.loadSessionWithTurnsDurationMs,
    restoreNormalizeTurnIdsDurationMs: timing.normalizeTurnIdsDurationMs,
    restoreTurnCatalogDurationMs: timing.turnCatalogDurationMs,
    restoreTotalDurationMs: timing.totalDurationMs,
    restoreTurnTailCount: timing.turnLoad?.requestedTailTurnCount,
    restoreTurnLoadedCount: timing.turnLoad?.loadedTurnCount,
    restoreTurnTotalCount: timing.turnLoad?.totalTurnCount,
    restoreTurnFileCount: timing.turnLoad?.turnFileCount,
    restoreTurnMissingFileCount: timing.turnLoad?.missingTurnFileCount,
    restoreTurnFastPath: timing.turnLoad?.fastPath,
    restoreTurnMetadataDurationMs: timing.turnLoad?.metadataDurationMs,
    restoreTurnStateDurationMs: timing.turnLoad?.stateDurationMs,
    restoreTurnScanDurationMs: timing.turnLoad?.scanDurationMs,
    restoreTurnReadDurationMs: timing.turnLoad?.readDurationMs,
    restoreTurnMaxReadDurationMs: timing.turnLoad?.maxTurnReadDurationMs,
    restoreTurnBuildSessionDurationMs: timing.turnLoad?.buildSessionDurationMs,
    restoreTurnTotalDurationMs: timing.turnLoad?.totalDurationMs,
  };
}

export function isUnsupportedTauriCommandError(error: unknown, command: string): boolean {
  const anyError = error as any;
  const originalError = anyError?.context?.originalError;
  const messageParts = [
    anyError?.message,
    typeof originalError === 'string' ? originalError : originalError?.message,
  ].filter((part): part is string => typeof part === 'string');
  const normalizedMessage = messageParts.join(' ').toLowerCase();
  const normalizedCommand = command.toLowerCase();
  const contextCommand =
    typeof anyError?.context?.command === 'string'
      ? anyError.context.command.toLowerCase()
      : '';
  const mentionsCommand =
    contextCommand === normalizedCommand ||
    normalizedMessage.includes(normalizedCommand);

  if (!mentionsCommand) {
    return false;
  }

  return normalizedMessage.includes('unknown command') ||
    normalizedMessage.includes('command not found') ||
    (normalizedMessage.includes('command') && normalizedMessage.includes('not found')) ||
    normalizedMessage.includes('not registered') ||
    normalizedMessage.includes('is not a function');
}

/** Transport / gateway failures must fail hydrate instead of falling through to more RPCs. */
export function isSessionRestoreTransportError(error: unknown): boolean {
  const anyError = error as { message?: unknown; context?: { originalError?: unknown } };
  const originalError = anyError?.context?.originalError;
  const messageParts = [
    anyError?.message,
    typeof originalError === 'string' ? originalError : (originalError as { message?: unknown })?.message,
  ].filter((part): part is string => typeof part === 'string');
  const normalizedMessage = messageParts.join(' ').toLowerCase();
  return (
    normalizedMessage.includes('504') ||
    normalizedMessage.includes('gateway timeout') ||
    normalizedMessage.includes('peer hostinvoke transport') ||
    normalizedMessage.includes('timed out') ||
    normalizedMessage.includes('timeout')
  );
}

/** `surfaceScopedKey` puts the surface first, so a key can name its own owner. */
export function surfaceOfScopedKey(key: string): DeviceSurfaceId | null {
  try {
    const parsed = JSON.parse(key) as unknown[];
    return typeof parsed[0] === 'string' ? parsed[0] : null;
  } catch {
    return null;
  }
}

/**
 * A capability is negotiated with one host, not with a path: an older peer that
 * rejects `restore_session_view` says nothing about this machine. Without the
 * surface every non-SSH host collapsed onto `'local'`, so one switch permanently
 * downgraded local history restore.
 */
export function restoreCommandSupportKey(
  command: string,
  remoteConnectionId?: string,
  remoteSshHost?: string
): string {
  return surfaceScopedKey(
    getActiveSurfaceId(),
    command,
    remoteConnectionId?.trim() || 'local',
    remoteSshHost?.trim().toLowerCase() || '',
  );
}


/** Decode built-in aliases without replacing custom, external, or retired bindings. */
export function resolveRestoredAgentType(...agentTypes: (string | null | undefined)[]): string {
  return canonicalAgentId(firstNonEmptyString(...agentTypes)?.trim() || 'Standard');
}

export type SessionHistoryWindowDirection = 'before' | 'after';
