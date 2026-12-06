import { describe, expect, it } from 'vitest';
import type { ProviderCatalog } from '@/infrastructure/api/service-api/AIApi';
import { resolveCatalogContextWindow } from './modelContextFallback';

const makeCatalog = (): ProviderCatalog => ({
  revision: 'test-rev',
  source: 'cache',
  providers: [
    {
      id: 'kilo',
      name: 'Kilo',
      source: 'models_dev',
      endpoints: [],
      models: [
        { id: 'openai/gpt-6.2-astra', source: 'models_dev', limits: { context: 1_050_000, output: 128_000 } },
        { id: 'z-ai/glm-5.4', source: 'models_dev', limits: { context: 1_048_576, output: 131_072 } },
      ],
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      source: 'models_dev',
      endpoints: [],
      models: [
        { id: 'z-ai/glm-5.4', source: 'models_dev', limits: { context: 1_048_576, output: 131_072 } },
        { id: 'qwen/qwen3.8-flash', source: 'models_dev', limits: { context: 1_000_000, output: 131_072 } },
        { id: 'alibaba/qwen3.8-27b', source: 'models_dev', limits: { context: 262_144, output: 131_072 } },
      ],
    },
    {
      id: 'tensorx',
      name: 'TensorX',
      source: 'models_dev',
      endpoints: [],
      models: [
        { id: 'qwen/qwen3.8-flash-next', source: 'models_dev', limits: { context: 262_144, output: 64_000 } },
      ],
    },
    {
      id: 'cortecs',
      name: 'Cortecs',
      source: 'models_dev',
      endpoints: [],
      models: [
        { id: 'glm-5.4', source: 'models_dev', limits: { context: 1_000_000, output: 128_000 } },
        { id: 'gpt-6.2-astra', source: 'models_dev', limits: { context: 1_050_000, output: 128_000 } },
      ],
    },
  ],
});

describe('resolveCatalogContextWindow', () => {
  it('prefers exact match inside the selected provider when present', () => {
    const catalog = makeCatalog();
    expect(resolveCatalogContextWindow(catalog, 'cortecs', 'glm-5.4')).toBe(1_000_000);
  });

  it('falls back across providers for custom gateways without provider id', () => {
    const catalog = makeCatalog();
    expect(resolveCatalogContextWindow(catalog, null, 'gpt-6.2-astra')).toBe(1_050_000);
    expect(resolveCatalogContextWindow(catalog, 'custom', 'glm-5.4')).toBe(1_000_000);
  });

  it('matches vendor-prefixed catalog entries when custom gateway exposes bare model ids', () => {
    const catalog = makeCatalog();
    // Remove exact unprefixed entry to ensure vendor-stripped consensus works.
    catalog.providers = catalog.providers.filter(p => p.id !== 'cortecs');
    expect(resolveCatalogContextWindow(catalog, 'custom', 'glm-5.4')).toBe(1_048_576);
    expect(resolveCatalogContextWindow(catalog, 'custom', 'gpt-6.2-astra')).toBe(1_050_000);
  });

  it('matches separator variants like qwen-3.8-27b against qwen3.8-27b', () => {
    const catalog = makeCatalog();
    expect(resolveCatalogContextWindow(catalog, 'custom', 'qwen-3.8-27b')).toBe(262_144);
  });

  it('prefers longest boundary-aligned base prefix for variant suffixes like -Uncensored', () => {
    const catalog = makeCatalog();
    expect(
      resolveCatalogContextWindow(catalog, 'custom', 'Qwen3.8-Flash-Next-Uncensored'),
    ).toBe(262_144);
  });

  it('returns undefined when no model matches', () => {
    const catalog = makeCatalog();
    expect(resolveCatalogContextWindow(catalog, 'custom', 'completely-unknown-model')).toBeUndefined();
  });

  it('resolves large remote model lists quickly using the indexed catalog cache', () => {
    const providers = Array.from({ length: 40 }, (_, pIdx) => ({
      id: `provider-${pIdx}`,
      name: `Provider ${pIdx}`,
      source: 'models_dev' as const,
      endpoints: [],
      models: Array.from({ length: 50 }, (_, mIdx) => ({
        id: `vendor-${pIdx}/model-${pIdx}-${mIdx}`,
        source: 'models_dev' as const,
        limits: { context: 128_000 + mIdx * 1000, output: 16_000 },
      })),
    }));
    const catalog: ProviderCatalog = {
      revision: 'perf-rev',
      source: 'cache',
      providers,
    };

    const remoteIds = Array.from({ length: 1000 }, (_, i) => (
      i % 2 === 0 ? `model-${i % 40}-${i % 50}-uncensored` : `unknown-relay/custom-${i}`
    ));
    const started = performance.now();
    const resolved = remoteIds.map(id => resolveCatalogContextWindow(catalog, null, id));
    const elapsed = performance.now() - started;

    expect(resolved[0]).toBe(128_000);
    expect(resolved[1]).toBeUndefined();
    // Indexed lookup over 1,000 remote models x 2,000 catalog entries stays well under 100ms.
    expect(elapsed).toBeLessThan(200);
  });
});
