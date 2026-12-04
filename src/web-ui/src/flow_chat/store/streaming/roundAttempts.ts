/**
 * Model-round attempt derivation and synchronization.
 *
 * Pure module: derives attempt groups from streamed items, keeps superseded
 * retries distinct from the active attempt, and merges host diagnostics.
 * Extracted from FlowChatStore (Milestone 3A).
 */

import type {
  AnyFlowItem,
  FlowToolItem,
  ModelRound,
  ModelRoundAttempt,
  ModelRoundAttemptDiagnostic,
} from '../../types/flow-chat';
import { isTransientToolStatus } from '../../utils/dialogTurnStability';
/** Keep mailbox edits in the attempt owner used by rendering and later stream writes. */
export function reconcileInteractionAttemptItems(round: ModelRound): ModelRound {
  if (!round.attempts?.length) return round;
  const attemptItems = flattenRoundAttemptItems(round);
  const isMailboxItem = (item: AnyFlowItem) => item.type === 'tool' &&
    item._runtimeInteractionProjection?.kind === 'user_question';
  if (!round.items.some(isMailboxItem) && !attemptItems.some(isMailboxItem)) return round;
  if (attemptItems.length === round.items.length &&
      attemptItems.every((item, index) => item === round.items[index])) return round;

  const itemsById = new Map(round.items.map(item => [item.id, item]));
  const ownedIds = new Set(round.attempts.flatMap(attempt => attempt.items.map(item => item.id)));
  const added = round.items.filter(item => !ownedIds.has(item.id));
  const attempts = round.attempts.map(attempt => ({
    ...attempt,
    items: attempt.items.flatMap(item => {
      const replacement = itemsById.get(item.id);
      return replacement ? [replacement] : [];
    }),
  }));
  if (added.length) {
    // Diagnostic-only attempts remain history. A recovered interaction must
    // have a visible current owner, even when the checkpoint has no live attempt.
    let active = sortAttemptEntries(attempts).at(-1);
    if (!active || active.diagnostic || active.status === 'superseded') {
      active = {
        id: `runtime-interaction:${round.id}`,
        index: Math.max(...attempts.map(attempt => attempt.index)) + 1,
        status: 'streaming',
        items: [],
      };
      attempts.push(active);
    }
    const owner = active;
    owner.items.push(...added.map(item => withAttemptMetadata(item, owner)));
  }
  return synchronizeRoundAttempts({ ...round, attempts });
}

export function itemMatchesIdentity(item: AnyFlowItem, itemId: string): boolean {
  if (item.id === itemId) {
    return true;
  }

  if (item.type === 'tool') {
    return (item as FlowToolItem).toolCall?.id === itemId;
  }

  return false;
}

export function withAttemptMetadata<T extends AnyFlowItem>(
  item: T,
  attempt: { id: string; index: number },
): T {
  if (item.attemptId === attempt.id && item.attemptIndex === attempt.index) {
    return item;
  }

  return {
    ...item,
    attemptId: attempt.id,
    attemptIndex: attempt.index,
  };
}

export function sortAttemptEntries<T extends { index: number }>(attempts: T[]): T[] {
  return [...attempts].sort((left, right) => left.index - right.index);
}

export function isFlowItemActiveStatus(status: AnyFlowItem['status']): boolean {
  return [
    'pending',
    'queued',
    'waiting',
    'preparing',
    'running',
    'streaming',
    'receiving',
    'pending_confirmation',
    'confirmed',
    'analyzing',
  ].includes(status);
}

export function normalizeSupersededItem(item: AnyFlowItem, endedAt: number): AnyFlowItem {
  if (item.type === 'text') {
    return {
      ...item,
      isStreaming: false,
      status: 'completed',
    };
  }

  if (item.type === 'thinking') {
    return {
      ...item,
      isStreaming: false,
      isCollapsed: true,
      status: 'completed',
    };
  }

  if (item.type === 'tool') {
    const toolItem = item as FlowToolItem;
    if (!isFlowItemActiveStatus(toolItem.status)) {
      return item;
    }

    const startTime = toolItem.startTime;
    return {
      ...toolItem,
      status: 'cancelled',
      requiresConfirmation: false,
      acpPermission: undefined,
      isParamsStreaming: false,
      interruptionReason: 'retry_superseded',
      endTime: toolItem.endTime ?? endedAt,
      durationMs: toolItem.durationMs ?? (
        typeof startTime === 'number' ? Math.max(0, endedAt - startTime) : undefined
      ),
      toolResult: toolItem.toolResult ?? {
        result: null,
        success: false,
        error: 'Superseded by a newer retry in the same model round.',
      },
    };
  }

  return item;
}

export function deriveAttemptStatus(
  round: ModelRound,
  attempt: ModelRoundAttempt,
  attemptIndex: number,
  attemptCount: number,
): ModelRoundAttempt['status'] {
  const isLatestAttempt = attemptIndex === attemptCount - 1;
  if (!isLatestAttempt) {
    return 'superseded';
  }

  if (round.status === 'completed') {
    return 'completed';
  }
  if (round.status === 'cancelled') {
    return 'cancelled';
  }
  if (round.status === 'error') {
    return 'failed';
  }
  if (attempt.status === 'superseded') {
    return 'superseded';
  }
  return 'streaming';
}

export function normalizePersistedToolInterruptionReason(
  interruptionReason: unknown,
  status: unknown,
): FlowToolItem['interruptionReason'] {
  if (interruptionReason === 'retry_superseded') {
    return 'retry_superseded';
  }

  if (interruptionReason === 'app_restart') {
    return 'app_restart';
  }

  return isTransientToolStatus(status) ? 'app_restart' : undefined;
}

export function flattenRoundAttemptItems(round: ModelRound): AnyFlowItem[] {
  const attempts = sortAttemptEntries(round.attempts ?? []);
  return attempts.flatMap(attempt => attempt.items);
}

export function deriveRoundAttemptsFromItems(items: AnyFlowItem[]): ModelRound['attempts'] | undefined {
  const attempts: Array<ModelRoundAttempt> = [];
  const byKey = new Map<string, number>();
  const leadingUnassigned: AnyFlowItem[] = [];
  let currentAttemptKey: string | null = null;
  let hasAttemptedItems = false;

  const getOrCreateAttempt = (id: string, index: number) => {
    const key = `${id}::${index}`;
    const existingIndex = byKey.get(key);
    if (existingIndex !== undefined) {
      return attempts[existingIndex];
    }

    const attempt: ModelRoundAttempt = { id, index, status: 'streaming', items: [] as AnyFlowItem[] };
    byKey.set(key, attempts.length);
    attempts.push(attempt);
    return attempt;
  };

  for (const item of items) {
    const attemptId = typeof item.attemptId === 'string' && item.attemptId.length > 0
      ? item.attemptId
      : undefined;
    const attemptIndex = typeof item.attemptIndex === 'number' && Number.isFinite(item.attemptIndex)
      ? item.attemptIndex
      : undefined;

    if (attemptId || attemptIndex !== undefined) {
      hasAttemptedItems = true;
      const resolvedIndex = attemptIndex ?? attempts.length + 1;
      const resolvedId = attemptId ?? `attempt:${resolvedIndex}`;
      const attempt = getOrCreateAttempt(resolvedId, resolvedIndex);

      if (leadingUnassigned.length > 0 && attempts.length === 1 && attempt.items.length === 0) {
        attempt.items.push(...leadingUnassigned.map(unassigned => withAttemptMetadata(unassigned, attempt)));
        leadingUnassigned.length = 0;
      }

      attempt.items.push(withAttemptMetadata(item, attempt));
      currentAttemptKey = `${attempt.id}::${attempt.index}`;
      continue;
    }

    if (currentAttemptKey) {
      const attemptIndexInList = byKey.get(currentAttemptKey);
      if (attemptIndexInList !== undefined) {
        const attempt = attempts[attemptIndexInList];
        attempt.items.push(withAttemptMetadata(item, attempt));
        continue;
      }
    }

    leadingUnassigned.push(item);
  }

  if (!hasAttemptedItems) {
    return undefined;
  }

  if (leadingUnassigned.length > 0 && attempts.length > 0) {
    const firstAttempt = attempts[0];
    firstAttempt.items.unshift(...leadingUnassigned.map(item => withAttemptMetadata(item, firstAttempt)));
  }

  return sortAttemptEntries(attempts);
}

export function synchronizeRoundAttempts(round: ModelRound): ModelRound {
  const attempts = round.attempts ?? deriveRoundAttemptsFromItems(round.items);
  if (!attempts || attempts.length === 0) {
    return round;
  }

  const endedAt = round.endTime ?? Date.now();
  const sortedAttempts = sortAttemptEntries(attempts).map((attempt, index, allAttempts) => {
    const status = deriveAttemptStatus(round, attempt, index, allAttempts.length);
    return {
      ...attempt,
      status,
      items: status === 'superseded'
        ? attempt.items.map(item => normalizeSupersededItem(item, endedAt))
        : attempt.items.map(item => {
            if (item.type === 'text') {
              return round.isStreaming ? item : { ...item, isStreaming: false };
            }
            if (item.type === 'thinking') {
              return round.isStreaming ? item : { ...item, isStreaming: false };
            }
            return item;
          }),
    };
  });
  return {
    ...round,
    attempts: sortedAttempts,
    items: flattenRoundAttemptItems({ ...round, attempts: sortedAttempts }),
  };
}

export function mergeModelRoundAttemptDiagnostics(
  round: ModelRound,
  diagnostics: ModelRoundAttemptDiagnostic[] | undefined,
  options: { supersedeMatchingAttempts?: boolean } = {},
): ModelRound {
  if (!diagnostics || diagnostics.length === 0) {
    return round;
  }

  const attempts = round.attempts ?? deriveRoundAttemptsFromItems(round.items) ?? [];
  const diagnosticByKey = new Map<string, ModelRoundAttemptDiagnostic>();
  for (const diagnostic of round.attemptDiagnostics ?? []) {
    diagnosticByKey.set(`${diagnostic.attemptId}::${diagnostic.attemptIndex}`, diagnostic);
  }
  for (const attempt of attempts) {
    if (attempt.diagnostic) {
      diagnosticByKey.set(`${attempt.diagnostic.attemptId}::${attempt.diagnostic.attemptIndex}`, attempt.diagnostic);
    }
  }
  for (const diagnostic of diagnostics) {
    diagnosticByKey.set(`${diagnostic.attemptId}::${diagnostic.attemptIndex}`, diagnostic);
  }

  const sortedDiagnostics = [...diagnosticByKey.values()].sort((left, right) => (
    left.attemptIndex - right.attemptIndex || left.attemptId.localeCompare(right.attemptId)
  ));
  const supersededKeys = new Set(
    options.supersedeMatchingAttempts
      ? diagnostics.map(diagnostic => `${diagnostic.attemptId}::${diagnostic.attemptIndex}`)
      : [],
  );
  const nextAttempts = attempts.map(attempt => {
    const key = `${attempt.id}::${attempt.index}`;
    const diagnostic = diagnosticByKey.get(key) ?? attempt.diagnostic;
    return supersededKeys.has(key)
      ? { ...attempt, status: 'superseded' as const, diagnostic }
      : diagnostic ? { ...attempt, diagnostic } : attempt;
  });
  const knownKeys = new Set(nextAttempts.map(attempt => `${attempt.id}::${attempt.index}`));

  for (const diagnostic of sortedDiagnostics) {
    const key = `${diagnostic.attemptId}::${diagnostic.attemptIndex}`;
    if (!knownKeys.has(key)) {
      nextAttempts.push({
        id: diagnostic.attemptId,
        index: diagnostic.attemptIndex,
        status: 'superseded',
        items: [],
        diagnostic,
      });
    }
  }

  return {
    ...round,
    attemptDiagnostics: sortedDiagnostics,
    attempts: sortAttemptEntries(nextAttempts),
  };
}

