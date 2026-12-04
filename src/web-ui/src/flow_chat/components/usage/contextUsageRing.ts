export type ContextUsageTone = 'normal' | 'warning' | 'critical';

/** Stroke circumference of the 12px ring glyph (radius 10 in its 24px viewBox). */
export const CONTEXT_USAGE_RING_CIRCUMFERENCE = 62.83;
export const CONTEXT_USAGE_WARNING_PERCENT = 80;
export const CONTEXT_USAGE_CRITICAL_PERCENT = 95;

export interface ContextUsageRing {
  currentTokens: number;
  maxTokens: number;
  percentage: number;
  tone: ContextUsageTone;
  /** SVG `stroke-dasharray` value for the filled arc. */
  dashArray: string;
}

export function resolveContextUsageRing(
  currentTokens: number | undefined,
  maxTokens: number | undefined,
): ContextUsageRing {
  const current = Number.isFinite(currentTokens) ? Math.max(0, Math.round(currentTokens ?? 0)) : 0;
  const max = Number.isFinite(maxTokens) ? Math.max(0, Math.round(maxTokens ?? 0)) : 0;
  const percentage = max > 0 ? Math.min(100, Math.max(0, Math.round((current / max) * 100))) : 0;
  const tone: ContextUsageTone = percentage >= CONTEXT_USAGE_CRITICAL_PERCENT
    ? 'critical'
    : percentage >= CONTEXT_USAGE_WARNING_PERCENT
      ? 'warning'
      : 'normal';
  return {
    currentTokens: current,
    maxTokens: max,
    percentage,
    tone,
    dashArray: `${((percentage / 100) * CONTEXT_USAGE_RING_CIRCUMFERENCE).toFixed(2)} ${CONTEXT_USAGE_RING_CIRCUMFERENCE}`,
  };
}
