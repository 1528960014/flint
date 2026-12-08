import type { DialogTurn } from '../types/flow-chat';

export type TurnCompletionNoticeTone = 'info' | 'warning' | 'error';

export interface TurnCompletionNotice {
  reasonCode: string;
  tone: TurnCompletionNoticeTone;
  titleKey: string;
  bodyKey?: string;
}

interface TurnCompletionNoticeConfig {
  tone: TurnCompletionNoticeTone;
  titleKey: string;
  bodyKey?: string;
}

interface NormalizedTurnCompletionNoticeState {
  reasonCode: string;
  hasFinalResponse?: boolean;
}

const NORMAL_FINISH_REASONS = new Set(['complete', 'completed', 'user_steering', 'background_quiet']);

const TURN_COMPLETION_NOTICE_CONFIG: Record<string, TurnCompletionNoticeConfig> = {
  repeated_tool_failures: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.repeatedToolFailures.title',
  },
  repeated_tool_calls: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.repeatedToolCalls.title',
  },
  max_rounds: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.maxRounds.title',
  },
  empty_round: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.emptyRound.title',
  },
  interrupted: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.interrupted.title',
  },
  interrupted_by_restart: {
    tone: 'warning',
    titleKey: 'turnCompletionNotice.interruptedByRestart.title',
    bodyKey: 'turnCompletionNotice.interruptedByRestart.body',
  },
};

const DEFAULT_TURN_COMPLETION_NOTICE: TurnCompletionNoticeConfig = {
  tone: 'warning',
  titleKey: 'turnCompletionNotice.generic.title',
};

function normalizeFinishReason(finishReason?: string): string | null {
  if (typeof finishReason !== 'string') {
    return null;
  }

  const normalized = finishReason.trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Returns true when a turn was cut short because the desktop app exited or
 * restarted (including legacy persisted ACP turns recorded as `acp_outcome_unknown`
 * / `acp_stop_unconfirmed`). These should be presented as a resumable restart
 * interruption rather than a network/model error with a struck-through prompt.
 */
export function isRestartInterruptedTurn(
  turn: Pick<DialogTurn, 'status' | 'finishReason' | 'errorDetail'> | null | undefined,
): boolean {
  if (!turn) {
    return false;
  }

  const reason = normalizeFinishReason(turn.finishReason);
  if (reason === 'interrupted_by_restart') {
    return turn.status === 'cancelled' || turn.status === 'error';
  }

  const recoveryConstraint = (turn.errorDetail as { recoveryConstraint?: unknown } | undefined)
    ?.recoveryConstraint;
  if (reason === 'acp_outcome_unknown' || recoveryConstraint === 'acp_stop_unconfirmed') {
    return turn.status === 'error' || turn.status === 'cancelled';
  }

  return false;
}

function normalizeNoticeState(
  turn: Pick<DialogTurn, 'finishReason' | 'hasFinalResponse'>,
): NormalizedTurnCompletionNoticeState | null {
  const reasonCode = normalizeFinishReason(turn.finishReason);
  if (!reasonCode || NORMAL_FINISH_REASONS.has(reasonCode)) {
    return null;
  }

  switch (reasonCode) {
    case 'repeated_tool_failures':
    case 'repeated_tool_calls':
      return {
        reasonCode,
        hasFinalResponse:
          typeof turn.hasFinalResponse === 'boolean' ? turn.hasFinalResponse : true,
      };
    default:
      return {
        reasonCode,
        hasFinalResponse:
          typeof turn.hasFinalResponse === 'boolean' ? turn.hasFinalResponse : undefined,
      };
  }
}

export function getTurnCompletionNotice(
  turn: Pick<DialogTurn, 'status' | 'finishReason' | 'hasFinalResponse' | 'errorDetail' | 'recovery'>,
): TurnCompletionNotice | null {
  if (isRestartInterruptedTurn(turn)) {
    const config = TURN_COMPLETION_NOTICE_CONFIG.interrupted_by_restart;
    return {
      reasonCode: 'interrupted_by_restart',
      tone: config.tone,
      titleKey: config.titleKey,
      bodyKey: config.bodyKey,
    };
  }

  if (
    turn.status === 'cancelled'
    && normalizeFinishReason(turn.finishReason) === 'interrupted'
    && turn.recovery?.status === 'interrupted'
  ) {
    return {
      reasonCode: 'interrupted',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.interrupted.title',
      bodyKey: 'turnCompletionNotice.interruptedByRestart.body',
    };
  }

  if (turn.status !== 'completed') {
    return null;
  }

  const normalized = normalizeNoticeState(turn);
  if (!normalized) {
    return null;
  }

  const config =
    TURN_COMPLETION_NOTICE_CONFIG[normalized.reasonCode] ?? DEFAULT_TURN_COMPLETION_NOTICE;
  return {
    reasonCode: normalized.reasonCode,
    tone: config.tone,
    titleKey: config.titleKey,
    bodyKey:
      normalized.hasFinalResponse === true
        ? 'turnCompletionNotice.finalResponseProvided'
        : config.bodyKey,
  };
}
