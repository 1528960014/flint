import type { UsageStatisticsEntry } from '@/infrastructure/api/tokenUsageStatisticsApi';

// The daemon applies Flint's canonical rate card (including Astra, Gemini,
// Qwen, GLM and DeepSeek long-context tiers) per request. Flat supplementary
// rates below are USD / million tokens, not an invoice or a family-wide guess.
const FLAT: Record<string, readonly [number, number, number, number]> = {
  // fresh input, cache read, cache write, output
  'gpt-4o': [2.5, 1.25, 2.5, 10],
  'gpt-4o-mini': [0.15, 0.075, 0.15, 0.6],
  'gpt-4.1': [2, 0.5, 2, 8],
  'gpt-4.1-mini': [0.4, 0.1, 0.4, 1.6],
  'gpt-5-mini': [0.25, 0.025, 0.25, 2],
  'gpt-5-nano': [0.05, 0.005, 0.05, 0.4],
};

export function estimateModelCost(entry: UsageStatisticsEntry, channel: string): number | null {
  if (entry.authentication === 'subscription' ||
      (entry.requests > 0 && entry.unknownUsageRequests === entry.requests) ||
      (entry.tokens > 0 && entry.inputTokens === 0 && entry.outputTokens === 0)) return null;
  // With no billing-mode receipt a subscription-capable ACP channel is not
  // evidence of a metered API charge. Explicit API-key receipts take precedence.
  if (!entry.authentication && /(?:antigravity|\bcodex\b|claude[- ]code|subscription|订阅)/i.test(channel)) return null;
  if (/(?:localhost|127\.0\.0\.1|\bollama\b|\bvllm\b|\blmstudio\b|self[-_ ]?host|自建|本地)/i.test(channel)) return null;
  if (entry.referenceCostUsd != null && Number.isFinite(entry.referenceCostUsd)) return entry.referenceCostUsd;
  const slug = entry.name.toLowerCase().split('/').pop() ?? '';
  const rate = FLAT[slug];
  if (!rate || entry.inputTokens == null || entry.outputTokens == null || entry.cachedTokens == null || entry.cacheWriteTokens == null) return null;
  const read = Math.min(entry.cachedTokens, entry.inputTokens);
  const write = Math.min(entry.cacheWriteTokens, entry.inputTokens - read);
  return ((entry.inputTokens - read - write) * rate[0] + read * rate[1] + write * rate[2] + entry.outputTokens * rate[3]) / 1e6;
}
