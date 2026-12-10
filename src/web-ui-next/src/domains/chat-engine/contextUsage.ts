import type { SessionUsageSummary } from '../contracts/chat';
import { asRecord, readNum } from './streamEventParsers';

export interface ContextUsage extends SessionUsageSummary { usedTokens?: number; estimated?: boolean; inputUnknown?: boolean }

export function parseContextUsage(raw: unknown): ContextUsage | null {
  const row = asRecord(raw);
  if (!row || row.isSubagent === true || row.is_subagent === true) return null;
  const count = (...keys: string[]) => {
    const n = readNum(row, ...keys);
    return n !== undefined && n >= 0 ? n : undefined;
  };
  const input = count('inputTokens', 'input_tokens');
  const used = count('usedTokens', 'used_tokens');
  const estimate = readNum(asRecord(row.tokenDetails ?? row.token_details), 'estimatedContextTokens', 'estimated_context_tokens');
  if (input === undefined && used === undefined && !(estimate && estimate > 0)) return null;
  return {
    inputTokens: input ?? 0, outputTokens: count('outputTokens', 'output_tokens') ?? 0,
    cachedTokens: count('cachedTokens', 'cached_tokens'), contextLimit: count('maxContextTokens', 'max_context_tokens', 'contextLimit', 'context_limit', 'maxTokens'),
    ...(input === undefined ? { inputUnknown: true } : {}),
    ...(used !== undefined ? { usedTokens: used } : !input && estimate && estimate > 0 ? { usedTokens: estimate, estimated: true } : {}),
  };
}

export function contextMeter(usage: ContextUsage | null, modelLimit?: number) {
  const used = usage ? usage.usedTokens ?? usage.inputTokens : undefined;
  const limit = (usage?.contextLimit || modelLimit) ?? 0;
  // Cache hits are part of the prompt, never additional occupied tokens.
  const percent = used !== undefined && limit > 0 ? Math.round(100 * used / limit) : undefined;
  return { used, limit, percent };
}

export function usageFromEvent(eventName: string, payload: Record<string, unknown>) {
  if (payload.isSubagent === true || payload.subagentParentInfo) return null;
  switch (eventName) {
    case 'agentic://token-usage-updated': return parseContextUsage(payload);
    case 'agentic://acp-context-usage-updated': return parseContextUsage({ usedTokens: payload.used, maxTokens: payload.size });
    case 'agentic://context-compression-completed': {
      if (payload.applied !== true) return null;
      const compressed = parseContextUsage({ usedTokens: payload.tokensAfter, maxTokens: payload.contextWindow });
      return compressed && { ...compressed, estimated: true };
    }
    default: return null;
  }
}
