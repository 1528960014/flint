import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import type { DelegationProgress } from '@/core/super-agent/types';

const reported = (n: number | undefined): n is number => n != null && Number.isFinite(n) && n >= 0;

/** Canvas nodes use a short line; details and the tooltip include the actual usage sample.
 * When `delegationId` is given, streaming heartbeats from the store override the
 * (possibly stale) overview snapshot without re-rendering the whole canvas. */
export function DelegationProgressLine({ progress, delegationId, compact = false }: {
  progress?: DelegationProgress | null;
  delegationId?: string;
  compact?: boolean;
}) {
  const { t, formatNumber } = useI18n('scenes/profile');
  const live = useSuperAgentStore((s) => (delegationId ? s.progressByDelegation[delegationId] : undefined));
  const active = live?.progress ?? progress;
  if (!active) return null;
  const { roundIndex, inputTokens, cachedTokens, contextTokens, lastToolName, phase } = active;
  const round = reported(roundIndex) && t('superAgent.progress.round', { round: formatNumber(roundIndex) });
  const input = reported(inputTokens) && t('superAgent.progress.input', { tokens: formatNumber(inputTokens) });
  const cached = reported(cachedTokens) && t('superAgent.progress.cached', { tokens: formatNumber(cachedTokens) });
  const context = reported(contextTokens) && t('superAgent.progress.context', { tokens: formatNumber(contextTokens) });
  const hit = reported(inputTokens) && inputTokens > 0 && reported(cachedTokens) && cachedTokens <= inputTokens
    && t('superAgent.progress.hitRate', {
      rate: formatNumber(cachedTokens / inputTokens, { style: 'percent', maximumFractionDigits: 1 }),
    });
  let stage: string | undefined;
  switch (phase) {
    case 'model': stage = t('superAgent.progress.model'); break;
    case 'thinking': stage = t('superAgent.progress.thinking'); break;
    case 'responding': stage = t('superAgent.progress.responding'); break;
    case 'planning': stage = t('superAgent.progress.planning'); break;
    case 'tool': stage = lastToolName || t('superAgent.progress.tool'); break;
  }
  const lastTool = phase !== 'tool' && lastToolName && t('superAgent.progress.lastTool', { name: lastToolName });
  const full = [round, stage, input, cached, hit, context, lastTool].filter(Boolean).join(' · ');
  if (!full) return null;
  const short = [round, hit || input || context || cached, stage || lastToolName].filter(Boolean).join(' · ');
  return <span className="sa2-progress" title={full}>{compact ? short : full}</span>;
}
