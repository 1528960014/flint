import type { ProviderCatalog } from '@/infrastructure/api/service-api/AIApi';

function positiveContext(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : undefined;
}

function stripVendorPrefix(modelId: string): string {
  const trimmed = modelId.trim().toLowerCase();
  const slashIndex = trimmed.lastIndexOf('/');
  return slashIndex >= 0 ? trimmed.slice(slashIndex + 1) : trimmed;
}

function stripTagSuffix(baseModelId: string): string {
  const colonIndex = baseModelId.indexOf(':');
  return colonIndex > 0 ? baseModelId.slice(0, colonIndex) : baseModelId;
}

function compactSeparators(value: string): string {
  return value.replace(/[-_.]+/g, '');
}

function pickConsensusContext(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  if (values.length === 1) return values[0];

  const counts = new Map<number, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  let bestValue = values[0];
  let bestCount = 0;
  for (const [value, count] of counts.entries()) {
    if (count > bestCount || (count === bestCount && value > bestValue)) {
      bestValue = value;
      bestCount = count;
    }
  }
  return bestValue;
}

interface CatalogContextIndex {
  byProvider: Map<string, Map<string, number>>;
  exactFull: Map<string, number>;
  exactBase: Map<string, number>;
  compactBase: Map<string, number>;
}

const providerListIndexCache = new WeakMap<
  ProviderCatalog['providers'],
  CatalogContextIndex
>();

function appendValue(bucket: Map<string, number[]>, key: string, value: number): void {
  const existing = bucket.get(key);
  if (existing) {
    existing.push(value);
  } else {
    bucket.set(key, [value]);
  }
}

function finalizeConsensusMap(buckets: Map<string, number[]>): Map<string, number> {
  const result = new Map<string, number>();
  for (const [key, values] of buckets.entries()) {
    const consensus = pickConsensusContext(values);
    if (consensus !== undefined) {
      result.set(key, consensus);
    }
  }
  return result;
}

function buildCatalogContextIndex(
  providers: ProviderCatalog['providers'],
): CatalogContextIndex {
  const byProvider = new Map<string, Map<string, number>>();
  const exactFullBuckets = new Map<string, number[]>();
  const exactBaseBuckets = new Map<string, number[]>();
  const compactBaseBuckets = new Map<string, number[]>();

  for (const provider of providers) {
    let providerModels = byProvider.get(provider.id);
    if (!providerModels) {
      providerModels = new Map<string, number>();
      byProvider.set(provider.id, providerModels);
    }

    for (const model of provider.models) {
      const ctx = positiveContext(model.limits?.context);
      if (ctx === undefined) continue;

      const candidateLower = model.id.trim().toLowerCase();
      if (!providerModels.has(candidateLower)) {
        providerModels.set(candidateLower, ctx);
      }
      appendValue(exactFullBuckets, candidateLower, ctx);

      const candidateBase = stripTagSuffix(stripVendorPrefix(candidateLower));
      if (!candidateBase) continue;

      appendValue(exactBaseBuckets, candidateBase, ctx);
      appendValue(compactBaseBuckets, compactSeparators(candidateBase), ctx);
    }
  }

  return {
    byProvider,
    exactFull: finalizeConsensusMap(exactFullBuckets),
    exactBase: finalizeConsensusMap(exactBaseBuckets),
    compactBase: finalizeConsensusMap(compactBaseBuckets),
  };
}

function getCatalogContextIndex(
  providers: ProviderCatalog['providers'],
): CatalogContextIndex {
  const cached = providerListIndexCache.get(providers);
  if (cached) return cached;
  const built = buildCatalogContextIndex(providers);
  providerListIndexCache.set(providers, built);
  return built;
}

/**
 * Resolves a model's context window from the local models.dev provider catalog.
 *
 * 1. Exact match inside the selected provider (when the user chose a built-in provider).
 * 2. Cross-provider fallback for custom relays/gateways whose `/v1/models` does not
 *    return `max_model_len` / `context_window`:
 *    - exact full id match
 *    - exact base model id match (ignoring vendor prefix like `openai/` or `z-ai/`)
 *    - separator-insensitive base id match (e.g. `qwen-3.8-27b` <-> `qwen3.8-27b`)
 *    - longest boundary-aligned base prefix match (e.g. `qwen3.8-flash-next-uncensored` -> `qwen3.8-flash-next`)
 */
export function resolveCatalogContextWindow(
  providerCatalog: ProviderCatalog | undefined,
  selectedProviderId: string | null | undefined,
  modelName: string,
): number | undefined {
  const providers = providerCatalog?.providers;
  const trimmed = modelName.trim();
  if (!providers?.length || !trimmed) {
    return undefined;
  }

  const index = getCatalogContextIndex(providers);
  const targetLower = trimmed.toLowerCase();

  if (selectedProviderId) {
    const directContext = index.byProvider.get(selectedProviderId)?.get(targetLower);
    if (directContext !== undefined) {
      return directContext;
    }
  }

  const exactFullMatch = index.exactFull.get(targetLower);
  if (exactFullMatch !== undefined) {
    return exactFullMatch;
  }

  const targetBase = stripTagSuffix(stripVendorPrefix(trimmed));
  if (!targetBase) {
    return undefined;
  }

  const exactBaseMatch = index.exactBase.get(targetBase);
  if (exactBaseMatch !== undefined) {
    return exactBaseMatch;
  }

  const targetCompact = compactSeparators(targetBase);
  const compactBaseMatch = index.compactBase.get(targetCompact);
  if (compactBaseMatch !== undefined) {
    return compactBaseMatch;
  }

  // Only fall back to prefix matching for tagged/fine-tuned variants like
  // `qwen3.8-flash-next-uncensored` -> `qwen3.8-flash-next`.
  // Scan boundaries from longest to shortest so the first hit in `exactBase`
  // is guaranteed to be the longest boundary-aligned prefix.
  for (let i = targetBase.length - 1; i >= 6; i -= 1) {
    const boundary = targetBase.charAt(i);
    if (boundary === '-' || boundary === '_' || boundary === ':') {
      const prefixMatch = index.exactBase.get(targetBase.slice(0, i));
      if (prefixMatch !== undefined) {
        return prefixMatch;
      }
    }
  }

  return undefined;
}
