import { describe, expect, it } from 'vitest';
import {
  CONTEXT_USAGE_RING_CIRCUMFERENCE,
  resolveContextUsageRing,
} from './contextUsageRing';

describe('context usage ring', () => {
  it('formats a clamped percentage and a full-circumference dash array', () => {
    expect(resolveContextUsageRing(25_000, 100_000)).toEqual({
      currentTokens: 25_000,
      maxTokens: 100_000,
      percentage: 25,
      tone: 'normal',
      dashArray: `${((25 / 100) * CONTEXT_USAGE_RING_CIRCUMFERENCE).toFixed(2)} ${CONTEXT_USAGE_RING_CIRCUMFERENCE}`,
    });
    expect(resolveContextUsageRing(150_000, 100_000)).toMatchObject({ percentage: 100, tone: 'critical' });
  });

  it('escalates tone at the warning and critical thresholds', () => {
    expect(resolveContextUsageRing(79, 100).tone).toBe('normal');
    expect(resolveContextUsageRing(80, 100).tone).toBe('warning');
    expect(resolveContextUsageRing(94, 100).tone).toBe('warning');
    expect(resolveContextUsageRing(95, 100).tone).toBe('critical');
  });

  it('keeps an unknown capacity empty instead of dividing by zero', () => {
    expect(resolveContextUsageRing(undefined, undefined)).toMatchObject({
      currentTokens: 0,
      maxTokens: 0,
      percentage: 0,
      tone: 'normal',
    });
  });
});
