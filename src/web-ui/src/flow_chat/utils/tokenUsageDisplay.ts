import { formatDuration } from '@/shared/utils/format';
import type { DialogTurn, Session, TokenUsage } from '../types/flow-chat';
import { LONG_CONTEXT_WARNING_THRESHOLD_TOKENS } from '@/shared/constants/modelContext';
import { i18nService } from '@/infrastructure/i18n';
import { automaticMaxOutputTokens } from '@/shared/utils/modelOutputTokens';
import { formatTokenCount } from '@/shared/utils/tokenUsageFormatting';

export const DEFAULT_MAX_CONTEXT_TOKENS = 128128;

export type ContextUsageSource = 'agent_prompt' | 'acp_context';

/** Arc Round 6: distinguish input context overflow from max_tokens output truncation. */
export type TokenLimitOverflowKind = 'tooManyInputTokens' | 'tooManyOutputTokens';

export interface ContextUsageDisplay {
  current: number;
  max: number;
  source: ContextUsageSource;
  estimated?: boolean;
  /** First-class measured prompt-cache read tokens (only set when reported). */
  cacheReadInputTokens?: number;
  /** First-class measured prompt-cache creation tokens (only set when reported). */
  cacheCreationInputTokens?: number;
  /** Measured fraction of context window consumed (0..1). */
  fractionOfContextUsed?: number;
}

/**
 * Classifies a provider/runtime error message into input vs output token overflow
 * so the UI can guide the user accurately (compact history vs raise max_tokens).
 */
export function classifyTokenLimitOverflow(
  errorMessage: string | undefined | null,
): TokenLimitOverflowKind | null {
  if (!errorMessage) return null;
  const text = errorMessage.toLowerCase();

  if (
    /too\s*many\s*output\s*tokens|max[_\s-]*output[_\s-]*tokens|max[_\s-]*tokens\s*(reached|exceeded|limit)|output\s*token\s*limit|finish[_\s-]*reason.*length/.test(
      text,
    )
  ) {
    return 'tooManyOutputTokens';
  }

  if (
    /too\s*many\s*input\s*tokens|prompt\s*is\s*too\s*long|context\s*(length|window)\s*(exceeded|overflow|limit)|maximum\s*context\s*length|input\s*tokens.*exceed/.test(
      text,
    )
  ) {
    return 'tooManyInputTokens';
  }

  return null;
}

export interface EstimatedSessionContextBreakdown {
  conversationTokens: number;
  toolTokens: number;
  thinkingTokens: number;
  totalEstimatedTokens: number;
  turnsCount: number;
  toolCallCount: number;
  modelName?: string;
}

/**
 * Estimates tokens from mixed CJK/ASCII text (~1.5 chars/token for CJK, ~4 chars/token for ASCII).
 */
function estimateTextTokens(text: string | undefined | null): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.ceil(cjk * 0.67 + other * 0.25);
}

function estimateUnknownPayloadTokens(value: unknown, capChars = 24_000): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') {
    return estimateTextTokens(value.length > capChars ? value.slice(0, capChars) : value);
  }
  try {
    const serialized = JSON.stringify(value);
    if (!serialized) return 0;
    return estimateTextTokens(serialized.length > capChars ? serialized.slice(0, capChars) : serialized);
  } catch {
    return 0;
  }
}

/**
 * Infers a realistic context window when an ACP/external backend has not yet
 * reported an explicit window size.
 */
export function inferModelContextWindow(modelName?: string): number | undefined {
  const probe = modelName?.trim().toLowerCase();
  if (!probe) return undefined;
  if (/\bgemini\b/.test(probe)) return 1_048_576;
  if (/\bgpt-?6\b|\bgpt-?5\b|\bcodex\b/.test(probe)) return 1_000_000;
  if (/\bclaude\b|\bsonnet\b|\bopus\b|\bhaiku\b/.test(probe)) return 200_000;
  if (/\bglm-?5\b|\bglm-?4\b|\bkimi\b/.test(probe)) return 200_000;
  if (/\bdeepseek\b|\bmimo\b|\bqwen\b/.test(probe)) return 128_000;
  return undefined;
}

/**
 * Estimates real session context composition from hydrated turns when native
 * backend 8-category inspection is unavailable (such as ACP sessions).
 */
export function estimateSessionContextBreakdown(session?: Session): EstimatedSessionContextBreakdown {
  if (!session) {
    return {
      conversationTokens: 0,
      toolTokens: 0,
      thinkingTokens: 0,
      totalEstimatedTokens: 0,
      turnsCount: 0,
      toolCallCount: 0,
    };
  }
  const turns = Array.isArray(session.dialogTurns) ? session.dialogTurns : [];
  let conversationTokens = 0;
  let toolTokens = 0;
  let thinkingTokens = 0;
  let toolCallCount = 0;

  for (const turn of turns) {
    const userText = typeof turn.userMessage?.content === 'string' ? turn.userMessage.content : '';
    conversationTokens += estimateTextTokens(userText);
    const rounds = Array.isArray(turn.modelRounds) ? turn.modelRounds : [];
    for (const round of rounds) {
      const items = Array.isArray(round.items) ? round.items : [];
      for (const item of items) {
        if (item.type === 'text') {
          conversationTokens += estimateTextTokens(item.content);
        } else if (item.type === 'thinking') {
          thinkingTokens += estimateTextTokens(item.content);
        } else if (item.type === 'tool') {
          toolCallCount += 1;
          toolTokens += estimateUnknownPayloadTokens(item.toolCall?.input, 8_000);
          toolTokens += estimateUnknownPayloadTokens(
            item.toolResult?.resultForAssistant ?? item.toolResult?.result,
            16_000,
          );
        }
      }
    }
  }

  return {
    conversationTokens,
    toolTokens,
    thinkingTokens,
    totalEstimatedTokens: conversationTokens + toolTokens + thinkingTokens,
    turnsCount: turns.length,
    toolCallCount,
    modelName: session.config?.modelName,
  };
}

export interface TranslationFn {
  (key: string, params?: Record<string, unknown>): string;
}

export interface ModelRoundCompletionMetaItem {
  key: 'completed' | 'duration';
  label: string;
  value: string;
}

export interface ModelSelectorTooltipRow {
  key: 'configName' | 'modelName' | 'contextWindow' | 'compressionTrigger' | 'contextUsage';
  label: string;
  value: string;
}

export interface ModelSelectorTooltipDetails {
  rows: ModelSelectorTooltipRow[];
  warning?: string;
}

const AUTO_COMPRESSION_SAFETY_RESERVE_TOKENS = 10_000;

export function formatCompactTokenCount(value: number): string {
  return formatTokenCount(
    value,
    (number, options) => i18nService.formatNumber(number, options),
  );
}

/** Mirrors the runtime compression budget in context_budget.rs. */
export function getCompressionTriggerTokens(
  contextWindow: number,
  configuredMaxOutputTokens?: number,
): number {
  const safeContextWindow = Math.max(0, Math.floor(contextWindow));
  const outputReserve = configuredMaxOutputTokens && configuredMaxOutputTokens > 0
    ? Math.floor(configuredMaxOutputTokens)
    : automaticMaxOutputTokens(safeContextWindow);
  return Math.max(
    0,
    safeContextWindow - outputReserve - AUTO_COMPRESSION_SAFETY_RESERVE_TOKENS,
  );
}

export function formatContextUsageValue(usage: ContextUsageDisplay): string | null {
  if (usage.current <= 0 || usage.max <= 0) {
    return null;
  }

  const percentage = Math.min(100, Math.round((usage.current / usage.max) * 100));
  return `${formatCompactTokenCount(usage.current)}/${formatCompactTokenCount(usage.max)} (${percentage}%)`;
}

export function buildModelSelectorTooltipDetails(params: {
  configName: string;
  modelName?: string;
  contextWindow?: number;
  configuredMaxOutputTokens?: number;
  /** null hides the member threshold when a pool owns input admission. */
  compressionTriggerTokens?: number | null;
  usage?: ContextUsageDisplay;
  t: TranslationFn;
}): ModelSelectorTooltipDetails {
  const {
    configName,
    modelName,
    contextWindow,
    configuredMaxOutputTokens,
    compressionTriggerTokens,
    usage,
    t,
  } = params;
  const rows: ModelSelectorTooltipRow[] = [];

  if (configName) {
    rows.push({
      key: 'configName',
      label: t('modelSelector.tooltip.configName'),
      value: configName,
    });
  }

  if (modelName) {
    rows.push({
      key: 'modelName',
      label: t('modelSelector.tooltip.modelName'),
      value: modelName,
    });
  }

  if (contextWindow && contextWindow > 0) {
    rows.push({
      key: 'contextWindow',
      label: t('modelSelector.tooltip.contextWindow'),
      value: formatCompactTokenCount(contextWindow),
    });
    if (compressionTriggerTokens !== null) rows.push({
      key: 'compressionTrigger',
      label: t('modelSelector.tooltip.compressionTrigger'),
      value: formatCompactTokenCount(
        compressionTriggerTokens ?? getCompressionTriggerTokens(contextWindow, configuredMaxOutputTokens),
      ),
    });
  }

  if (usage) {
    const contextUsageValue = formatContextUsageValue(usage);
    if (contextUsageValue) {
      rows.push({
        key: 'contextUsage',
        label: usage.source === 'acp_context'
          ? t('modelSelector.contextUsage.acpContextLabel')
          : t('modelSelector.contextUsage.agentPromptLabel'),
        value: contextUsageValue,
      });
    }
  }

  return {
    rows,
    warning: contextWindow && contextWindow > LONG_CONTEXT_WARNING_THRESHOLD_TOKENS
      ? t('modelSelector.tooltip.longContextWarning')
      : undefined,
  };
}

/**
 * Derive the latest terminal turn-with-usage's token usage as a
 * context-usage approximation when it represents exactly one model round.
 *
 * Used as a fallback to restore `session.currentTokenUsage` when a session is
 * hydrated from persisted history and no exact last-request usage was stored
 * in session metadata. Dialog turn usage accumulates across model rounds, so
 * a multi-round latest turn is not usable. In that case we must not scan past
 * it and mislabel an older request as the last request.
 */
export function deriveContextUsageFromTurns(turns: DialogTurn[] | undefined): TokenUsage | undefined {
  if (!turns) {
    return undefined;
  }

  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i];
    const usage = turn.tokenUsage;
    if (
      !usage
      || (
        turn.status !== 'completed'
        && turn.status !== 'error'
        && turn.status !== 'cancelled'
      )
    ) {
      continue;
    }

    if (
      turn.modelRounds.length === 1
      && typeof usage.inputTokens === 'number'
      && Number.isFinite(usage.inputTokens)
      && usage.inputTokens > 0
    ) {
      return {
        ...usage,
        turnId: turn.id,
      };
    }

    return undefined;
  }
  return undefined;
}

export function getSessionContextUsageDisplay(session?: Session): ContextUsageDisplay {
  if (!session) {
    return {
      current: 0,
      max: DEFAULT_MAX_CONTEXT_TOKENS,
      source: 'agent_prompt',
    };
  }

  const inferredMax = session.currentTokenUsage?.maxContextTokens || session.maxContextTokens
    || inferModelContextWindow(session.config?.modelName)
    || DEFAULT_MAX_CONTEXT_TOKENS;

  if (session.currentAcpContextUsage && session.currentAcpContextUsage.size > 0) {
    return {
      current: session.currentAcpContextUsage.used,
      max: session.currentAcpContextUsage.size,
      source: 'acp_context',
    };
  }

  const nativeUsage = session.currentTokenUsage;
  const nativeTokens = nativeUsage?.inputTokens || 0;
  if (nativeTokens > 0) {
    const cacheReadInputTokens = nativeUsage?.cacheReadInputTokens;
    const cacheCreationInputTokens = nativeUsage?.cacheCreationInputTokens;
    const fractionOfContextUsed =
      typeof nativeUsage?.fractionOfContextUsed === 'number'
        ? Math.min(1, Math.max(0, nativeUsage.fractionOfContextUsed))
        : undefined;
    return {
      current: nativeTokens,
      ...((nativeUsage?.estimated || nativeUsage?.source === 'context_compression') ? { estimated: true } : {}),
      max: inferredMax,
      source: 'agent_prompt',
      ...(typeof cacheReadInputTokens === 'number' ? { cacheReadInputTokens } : {}),
      ...(typeof cacheCreationInputTokens === 'number' ? { cacheCreationInputTokens } : {}),
      ...(typeof fractionOfContextUsed === 'number' ? { fractionOfContextUsed } : {}),
    };
  }

  const isAcp = Boolean(
    session.config?.agentType?.startsWith('acp:')
    || (session as unknown as { externalAgentId?: string }).externalAgentId,
  );
  const estimated = estimateSessionContextBreakdown(session);
  if (estimated.totalEstimatedTokens > 0) {
    return {
      current: estimated.totalEstimatedTokens,
      max: inferredMax,
      source: isAcp ? 'acp_context' : 'agent_prompt',
      estimated: true,
    };
  }

  return {
    current: 0,
    max: inferredMax,
    source: isAcp ? 'acp_context' : 'agent_prompt',
  };
}

export interface MeasuredContextMetrics {
  fractionOfContextUsed: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
}

/**
 * Returns only provider-measured prompt cache & context fraction metrics without
 * fabricating unmeasured breakdowns.
 */
export function getMeasuredContextMetrics(session?: Session): MeasuredContextMetrics {
  const display = getSessionContextUsageDisplay(session);
  const usage = session?.currentTokenUsage;
  const cacheReadInputTokens =
    typeof usage?.cacheReadInputTokens === 'number'
      ? usage.cacheReadInputTokens
      : typeof usage?.cachedTokens === 'number'
        ? usage.cachedTokens
        : null;
  const cacheCreationInputTokens =
    typeof usage?.cacheCreationInputTokens === 'number'
      ? usage.cacheCreationInputTokens
      : null;
  const fractionOfContextUsed =
    typeof usage?.fractionOfContextUsed === 'number'
      ? Math.min(1, Math.max(0, usage.fractionOfContextUsed))
      : !display.estimated && display.current > 0 && display.max > 0
        ? Math.min(1, Math.max(0, display.current / display.max))
        : null;

  return {
    fractionOfContextUsed,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  };
}

export function buildContextUsageTooltip(params: {
  baseTooltip: string;
  usage: ContextUsageDisplay;
  t: TranslationFn;
}): string {
  const { baseTooltip, usage, t } = params;
  if (usage.current <= 0 || usage.max <= 0) {
    return baseTooltip;
  }

  const usageText = formatContextUsageValue(usage);
  const usageLabel = usage.source === 'acp_context'
    ? t('modelSelector.contextUsage.acpContext', { usage: usageText })
    : t('modelSelector.contextUsage.agentPrompt', { usage: usageText });

  return [baseTooltip, usageLabel].filter(Boolean).join(' · ');
}

export function formatElapsedDuration(durationMs: number): string {
  return formatDuration(durationMs);
}

export function buildModelRoundCompletionMeta(params: {
  completedAt?: number;
  durationMs?: number;
  status?: string;
  formatTime: (timestamp: number) => string;
  t: TranslationFn;
}): ModelRoundCompletionMetaItem[] {
  const { completedAt, durationMs, status, formatTime, t } = params;
  const items: ModelRoundCompletionMetaItem[] = [];

  if (typeof completedAt === 'number' && Number.isFinite(completedAt)) {
    items.push({
      key: 'completed',
      label: status === 'cancelled'
        ? t('modelRound.meta.stopped')
        : t('modelRound.meta.completed'),
      value: formatTime(completedAt),
    });
  }

  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    items.push({
      key: 'duration',
      label: t('modelRound.meta.duration'),
      value: formatElapsedDuration(durationMs),
    });
  }

  return items;
}
