import { describe, expect, it } from 'vitest';
import { getTurnCompletionNotice, isRestartInterruptedTurn } from './turnCompletionNotice';

describe('getTurnCompletionNotice', () => {
  it('returns null for normal completed turns', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'complete',
    } as any)).toBeNull();
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'completed',
      hasFinalResponse: true,
    } as any)).toBeNull();
  });

  it.each([true, false, undefined])('does not warn on user steering (final response: %s)', (hasFinalResponse) => {
    expect(getTurnCompletionNotice({
      status: 'completed', finishReason: 'user_steering', hasFinalResponse,
    })).toBeNull();
  });

  it('returns null for non-completed turns', () => {
    expect(getTurnCompletionNotice({
      status: 'processing',
      finishReason: 'max_rounds',
    } as any)).toBeNull();
  });

  it('shows a final-response body for max-round turns that produced a final reply', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'max_rounds',
      hasFinalResponse: true,
    } as any)).toMatchObject({
      reasonCode: 'max_rounds',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.maxRounds.title',
      bodyKey: 'turnCompletionNotice.finalResponseProvided',
    });
  });

  it('omits the body when the turn ended without a final response', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_failures',
      hasFinalResponse: false,
    } as any)).toMatchObject({
      reasonCode: 'repeated_tool_failures',
      titleKey: 'turnCompletionNotice.repeatedToolFailures.title',
    });
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_failures',
      hasFinalResponse: false,
    } as any)?.bodyKey).toBeUndefined();
  });

  it('distinguishes repeated_tool_calls from repeated_tool_failures', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_calls',
      hasFinalResponse: true,
    } as any)).toMatchObject({
      reasonCode: 'repeated_tool_calls',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.repeatedToolCalls.title',
      bodyKey: 'turnCompletionNotice.finalResponseProvided',
    });
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_calls',
      hasFinalResponse: false,
    } as any)).toMatchObject({
      reasonCode: 'repeated_tool_calls',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.repeatedToolCalls.title',
    });
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_calls',
      hasFinalResponse: false,
    } as any)?.bodyKey).toBeUndefined();
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'repeated_tool_calls',
    } as any)).toMatchObject({
      reasonCode: 'repeated_tool_calls',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.repeatedToolCalls.title',
      bodyKey: 'turnCompletionNotice.finalResponseProvided',
    });
  });

  it('omits body text for terse reasons', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'interrupted',
    } as any)).toMatchObject({
      reasonCode: 'interrupted',
      titleKey: 'turnCompletionNotice.interrupted.title',
    });
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'interrupted',
    } as any)?.bodyKey).toBeUndefined();
  });

  it('falls back to a generic notice for unknown abnormal reasons', () => {
    expect(getTurnCompletionNotice({
      status: 'completed',
      finishReason: 'unexpected_reason',
    } as any)).toMatchObject({
      reasonCode: 'unexpected_reason',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.generic.title',
    });
  });
  it('treats an admitted empty background ending as normal completion', () => {
    expect(getTurnCompletionNotice({ status: 'completed', finishReason: 'background_quiet', hasFinalResponse: false })).toBeNull();
  });

  it('produces a restart-interrupted notice for cancelled restart turns and legacy acp_outcome_unknown turns', () => {
    expect(isRestartInterruptedTurn({
      status: 'cancelled',
      finishReason: 'interrupted_by_restart',
    })).toBe(true);
    expect(getTurnCompletionNotice({
      status: 'cancelled',
      finishReason: 'interrupted_by_restart',
    })).toMatchObject({
      reasonCode: 'interrupted_by_restart',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.interruptedByRestart.title',
      bodyKey: 'turnCompletionNotice.interruptedByRestart.body',
    });

    expect(isRestartInterruptedTurn({
      status: 'error',
      finishReason: 'acp_outcome_unknown',
      errorDetail: { category: 'unknown' },
    })).toBe(true);
    expect(getTurnCompletionNotice({
      status: 'error',
      finishReason: 'acp_outcome_unknown',
      errorDetail: { category: 'unknown' },
    })).toMatchObject({
      reasonCode: 'interrupted_by_restart',
      tone: 'warning',
      titleKey: 'turnCompletionNotice.interruptedByRestart.title',
      bodyKey: 'turnCompletionNotice.interruptedByRestart.body',
    });
  });

});
