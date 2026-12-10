import type { Ledger, ModelRow } from './ledger';

// Supplement only exact, flat-rate models not priced by the daemon. Never infer a
// long-context tier from aggregated input. USD per million [fresh, read, write, output].
const flat = new Map<string, readonly [number, number, number, number]>([
  ['gpt-4o', [2.5, 1.25, 2.5, 10]], ['gpt-4o-mini', [.15, .075, .15, .6]],
  ['gpt-4.1', [2, .5, 2, 8]], ['gpt-4.1-mini', [.4, .1, .4, 1.6]],
  ['gpt-5-mini', [.25, .025, .25, 2]], ['gpt-5-nano', [.05, .005, .05, .4]],
]);

function estimate(row: ModelRow, channel: string): number | null {
  if (row.authentication === 'subscription' || (row.requests > 0 && row.unknownUsageRequests === row.requests) ||
    (row.tokens > 0 && row.inputTokens === 0 && row.outputTokens === 0)) return null;
  if (!row.authentication && /antigravity|\bcodex\b|claude[- ]code|subscription|订阅/i.test(channel)) return null;
  if (/localhost|127\.0\.0\.1|\bollama\b|\bvllm\b|self[-_ ]?host|自建|本地/i.test(channel)) return null;
  if (row.referenceCostUsd != null) return row.referenceCostUsd;
  const rate = flat.get(row.name.toLowerCase().split('/').pop() ?? '');
  const { inputTokens: input, outputTokens: output, cachedTokens: read, cacheWriteTokens: write } = row;
  if (!rate || input == null || output == null || read == null || write == null || read + write > input) return null;
  return ((input - read - write) * rate[0] + read * rate[1] + write * rate[2] + output * rate[3]) / 1e6;
}

export function priceSummary(stats: Ledger) {
  let usd = 0, priced = 0, subscription = 0, hasPrice = false;
  function collect(model: ModelRow, channel: string) {
    if (model.authentication === 'subscription') { subscription += model.tokens; return; }
    const value = estimate(model, channel);
    if (value !== null) { usd += value; priced += model.tokens; hasPrice = true; }
  }
  // Model rows under channels and unroutedModels partition the receipts. byModel
  // and byAssistantChannel are parallel views and must NEVER be added to these.
  for (const channel of stats.byChannel ?? []) {
    for (const model of channel.models ?? []) collect(model, channel.name);
  }
  for (const model of stats.unroutedModels ?? []) collect(model, model.providerName ?? '');
  return { usd: hasPrice || stats.totalRequests === 0 ? usd : null, priced, subscription,
    unpriced: Math.max(0, stats.totalTokens - priced - subscription) };
}

export function cacheSummary(stats: Ledger) {
  const { totalCacheReportedInputTokens: reported, totalCachedTokens: read, totalCacheWriteTokens: write } = stats;
  const hit = reported != null && reported > 0 && read != null && read <= reported ? read / reported : null;
  const fresh = reported === 0 ? null : stats.freshInputTokens ??
    (reported != null && read != null && write != null && reported >= read + write ? reported - read - write : null);
  const unknown = stats.totalInputTokens != null && reported != null ? Math.max(0, stats.totalInputTokens - reported) : null;
  return { hit, fresh, unknown };
}
