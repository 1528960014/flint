import type {
  AnyFlowItem,
  DialogTurn,
  FlowItem,
  FlowToolItem,
  ModelRound,
} from '../../types/flow-chat';
import {
  deriveRoundAttemptsFromItems,
  itemMatchesIdentity,
  sortAttemptEntries,
  synchronizeRoundAttempts,
  withAttemptMetadata,
} from './roundAttempts';

export interface ModelRoundItemPatch {
  itemId: string;
  changes: Partial<FlowItem>;
}

/**
 * Apply a batch of item patches across all model rounds of a dialog turn.
 */
export function applyBatchModelRoundItemUpdates(
  turn: DialogTurn,
  updates: readonly ModelRoundItemPatch[],
): DialogTurn {
  if (updates.length === 0) return turn;

  let anyRoundChanged = false;
  const updatedModelRounds = turn.modelRounds.map((round) => {
    const activeAttempts = round.attempts ?? deriveRoundAttemptsFromItems(round.items);

    if (activeAttempts && activeAttempts.length > 0) {
      let roundChanged = false;
      const nextAttempts = activeAttempts.map((attempt) => {
        let attemptChanged = false;
        const nextItems = attempt.items.map((item) => {
          const update = updates.find((u) => itemMatchesIdentity(item, u.itemId));
          if (!update) {
            return item;
          }

          attemptChanged = true;
          roundChanged = true;
          return { ...item, ...update.changes } as AnyFlowItem;
        });

        return attemptChanged ? { ...attempt, items: nextItems } : attempt;
      });

      if (!roundChanged) {
        return round;
      }

      anyRoundChanged = true;
      return synchronizeRoundAttempts({
        ...round,
        attempts: nextAttempts,
      });
    }

    let roundChanged = false;
    const nextItems = round.items.map((item) => {
      const update = updates.find((u) => itemMatchesIdentity(item, u.itemId));
      if (!update) {
        return item;
      }
      roundChanged = true;
      return { ...item, ...update.changes } as AnyFlowItem;
    });

    if (!roundChanged) {
      return round;
    }

    anyRoundChanged = true;
    return {
      ...round,
      items: nextItems,
    };
  });

  if (!anyRoundChanged) {
    return turn;
  }

  return {
    ...turn,
    modelRounds: updatedModelRounds,
  };
}

export interface AppendModelRoundItemResult {
  turn: DialogTurn;
  missingRoundReason?: 'round_not_found' | 'no_rounds';
}

/**
 * Append a new item to a specific (or latest) model round, keeping attempt buckets synchronized.
 */
export function appendModelRoundItem(
  turn: DialogTurn,
  item: AnyFlowItem,
  modelRoundId?: string,
): AppendModelRoundItemResult {
  let targetModelRoundIndex = turn.modelRounds.length - 1;
  if (modelRoundId) {
    targetModelRoundIndex = turn.modelRounds.findIndex((round) => round.id === modelRoundId);
    if (targetModelRoundIndex === -1) {
      return { turn, missingRoundReason: 'round_not_found' };
    }
  }

  if (targetModelRoundIndex === -1) {
    return { turn, missingRoundReason: 'no_rounds' };
  }

  const targetModelRound = turn.modelRounds[targetModelRoundIndex];
  const existingItem = targetModelRound.items.find((existing) => existing.id === item.id);
  if (existingItem) {
    return { turn };
  }

  const updatedModelRounds = [...turn.modelRounds];
  const activeAttempts =
    targetModelRound.attempts ?? deriveRoundAttemptsFromItems(targetModelRound.items);
  const incomingAttemptId =
    typeof item.attemptId === 'string' && item.attemptId.length > 0 ? item.attemptId : undefined;
  const incomingAttemptIndex =
    typeof item.attemptIndex === 'number' && Number.isFinite(item.attemptIndex)
      ? item.attemptIndex
      : undefined;

  if (!activeAttempts || activeAttempts.length === 0) {
    if (!incomingAttemptId && incomingAttemptIndex === undefined) {
      updatedModelRounds[targetModelRoundIndex] = {
        ...targetModelRound,
        items: [...targetModelRound.items, item],
      };
    } else {
      const initialAttempt = {
        id: incomingAttemptId ?? `attempt:${incomingAttemptIndex ?? 1}`,
        index: incomingAttemptIndex ?? 1,
      };
      const attemptItems = [
        ...targetModelRound.items.map((existing) => withAttemptMetadata(existing, initialAttempt)),
        withAttemptMetadata(item, initialAttempt),
      ];
      updatedModelRounds[targetModelRoundIndex] = synchronizeRoundAttempts({
        ...targetModelRound,
        attempts: [
          {
            ...initialAttempt,
            status: 'streaming',
            items: attemptItems,
          },
        ],
      });
    }
  } else {
    const latestAttempt = sortAttemptEntries(activeAttempts)[activeAttempts.length - 1];
    const targetAttempt = {
      id: incomingAttemptId ?? latestAttempt.id,
      index: incomingAttemptIndex ?? latestAttempt.index,
    };
    const normalizedItem = withAttemptMetadata(item, targetAttempt);
    const targetAttemptKey = `${targetAttempt.id}::${targetAttempt.index}`;
    let attemptFound = false;
    const nextAttempts = activeAttempts.map((attempt) => {
      const attemptKey = `${attempt.id}::${attempt.index}`;
      if (attemptKey !== targetAttemptKey) {
        return attempt;
      }

      attemptFound = true;
      return {
        ...attempt,
        items: [...attempt.items, normalizedItem],
      };
    });

    updatedModelRounds[targetModelRoundIndex] = synchronizeRoundAttempts({
      ...targetModelRound,
      attempts: attemptFound
        ? nextAttempts
        : [...nextAttempts, { ...targetAttempt, status: 'streaming', items: [normalizedItem] }],
    });
  }

  return {
    turn: {
      ...turn,
      modelRounds: updatedModelRounds,
    },
  };
}

/**
 * Patch a single item inside a turn's model rounds, skipping derivation for rounds
 * that cannot contain the item.
 */
export function applyModelRoundItemUpdate(
  turn: DialogTurn,
  itemId: string,
  updates: Partial<FlowItem>,
): { turn: DialogTurn; updated: boolean } {
  // Streaming updates almost always target the newest model round; scan backward
  // and skip rounds that do not contain itemId without allocating throwaway arrays.
  const rounds = turn.modelRounds;
  let matchedIndex = -1;
  let updatedRound: ModelRound | undefined;

  for (let r = rounds.length - 1; r >= 0; r -= 1) {
    const modelRound = rounds[r];
    const recordedAttempts = modelRound.attempts;
    const inItems = modelRound.items.some((item: any) => itemMatchesIdentity(item, itemId));
    const inRecordedAttempts = recordedAttempts
      ? recordedAttempts.some((attempt) => attempt.items.some((item) => itemMatchesIdentity(item, itemId)))
      : false;

    if (!inItems && !inRecordedAttempts) {
      continue;
    }

    const activeAttempts = recordedAttempts ?? deriveRoundAttemptsFromItems(modelRound.items);
    if (activeAttempts && activeAttempts.length > 0) {
      let foundInAttempts = false;
      const nextAttempts = activeAttempts.map((attempt) => {
        if (!attempt.items.some((item) => itemMatchesIdentity(item, itemId))) {
          return attempt;
        }
        foundInAttempts = true;
        const nextItems = attempt.items.map((item) =>
          itemMatchesIdentity(item, itemId) ? ({ ...item, ...updates } as AnyFlowItem) : item,
        );
        return { ...attempt, items: nextItems };
      });

      if (foundInAttempts) {
        matchedIndex = r;
        updatedRound = synchronizeRoundAttempts({
          ...modelRound,
          attempts: nextAttempts,
        });
        break;
      }
    }

    if (inItems) {
      matchedIndex = r;
      updatedRound = {
        ...modelRound,
        items: modelRound.items.map((item: any) =>
          itemMatchesIdentity(item, itemId) ? { ...item, ...updates } : item,
        ),
      };
      break;
    }
  }

  if (matchedIndex === -1 || !updatedRound) {
    return { turn, updated: false };
  }

  const updatedModelRounds = rounds.slice();
  updatedModelRounds[matchedIndex] = updatedRound;

  return {
    turn: {
      ...turn,
      modelRounds: updatedModelRounds,
    },
    updated: true,
  };
}

/**
 * Locate a tool item inside a turn by either item ID or `toolCall.id`.
 */
export function findToolItemInTurn(dialogTurn: DialogTurn, toolUseId: string): FlowItem | null {
  for (const modelRound of dialogTurn.modelRounds) {
    const item = modelRound.items.find((candidate: any) => {
      if (candidate.id === toolUseId) return true;
      if (candidate.type === 'tool') {
        const toolItem = candidate as FlowToolItem;
        return toolItem.toolCall?.id === toolUseId;
      }
      return false;
    });
    if (item) {
      return item;
    }
  }
  return null;
}
