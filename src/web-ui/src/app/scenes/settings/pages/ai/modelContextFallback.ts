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

  const targetLower = trimmed.toLowerCase();
  const targetBase = stripTagSuffix(stripVendorPrefix(trimmed));
  const targetCompact = compactSeparators(targetBase);

  if (selectedProviderId) {
    const provider = providers.find(item => item.id === selectedProviderId);
    const direct = provider?.models.find(model => model.id.trim().toLowerCase() === targetLower);
    const directContext = positiveContext(direct?.limits?.context);
    if (directContext !== undefined) {
      return directContext;
    }
  }

  const exactFull: number[] = [];
  const exactBase: number[] = [];
  const compactBase: number[] = [];
  let longestPrefixLen = 0;
  let longestPrefixValues: number[] = [];

  for (const provider of providers) {
    for (const model of provider.models) {
      const ctx = positiveContext(model.limits?.context);
      if (ctx === undefined) continue;

      const candidateLower = model.id.trim().toLowerCase();
      if (candidateLower === targetLower) {
        exactFull.push(ctx);
        continue;
      }

      const candidateBase = stripTagSuffix(stripVendorPrefix(candidateLower));
      if (!candidateBase) continue;

      if (candidateBase === targetBase) {
        exactBase.push(ctx);
        continue;
      }

      if (compactSeparators(candidateBase) === targetCompact) {
        compactBase.push(ctx);
        continue;
      }

      // Only fall back to prefix matching for tagged/fine-tuned variants like
      // `qwen3.8-flash-next-uncensored` -> `qwen3.8-flash-next`.
      if (
        candidateBase.length >= 6
        && targetBase.length > candidateBase.length
        && targetBase.startsWith(candidateBase)
      ) {
        const boundary = targetBase.charAt(candidateBase.length);
        if (boundary === '-' || boundary === '_' || boundary === ':') {
          if (candidateBase.length > longestPrefixLen) {
            longestPrefixLen = candidateBase.length;
            longestPrefixValues = [ctx];
          } else if (candidateBase.length === longestPrefixLen) {
            longestPrefixValues.push(ctx);
          }
        }
      }
    }
  }

  return (
    pickConsensusContext(exactFull)
    ?? pickConsensusContext(exactBase)
    ?? pickConsensusContext(compactBase)
    ?? pickConsensusContext(longestPrefixValues)
  );
}
