// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryWorkbenchUnavailableError,
  type MemoryWorkbenchApi,
} from './memoryWorkbenchApi';
import { MemoryEmbeddingSettings } from './MemoryEmbeddingSettings';
import type {
  MemoryCloudEmbeddingConfig,
  MemoryCloudEmbeddingWriteConfig,
} from './types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  t: (key: string) => key,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t }),
}));

function createApi(initial: MemoryCloudEmbeddingConfig) {
  let config = { ...initial };
  const getCloudEmbeddingConfig = vi.fn(async () => config);
  const setCloudEmbeddingConfig = vi.fn(async (write: MemoryCloudEmbeddingWriteConfig) => {
    config = {
      ...config,
      ...write,
      hasApiKey: Boolean(write.apiKey) || config.hasApiKey,
    };
    return config;
  });
  const testCloudEmbedding = vi.fn(async () => ({
    ok: true,
    latencyMs: 12,
    model: 'embed-small',
    dimensions: 1536,
  }));
  const reindexMemories = vi.fn(async () => ({
    indexedCount: 42,
  }));
  const api: MemoryWorkbenchApi = {
    listMemories: vi.fn(),
    searchMemories: vi.fn(),
    rememberMemory: vi.fn(),
    consolidateMemories: vi.fn(),
    updateMemory: vi.fn(),
    forgetMemory: vi.fn(),
    getConsolidationDiff: vi.fn(),
    rollbackConsolidation: vi.fn(),
    reindexMemories,
    getCloudEmbeddingConfig,
    setCloudEmbeddingConfig,
    testCloudEmbedding,
  };
  return {
    api,
    reindexMemories,
    getCloudEmbeddingConfig,
    setCloudEmbeddingConfig,
    testCloudEmbedding,
  };
}

function setNativeValue(element: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
    element,
    value,
  );
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('memory cloud embedding settings', () => {
  let host: HTMLDivElement;
  let root: Root;

  const render = async (api: MemoryWorkbenchApi) => {
    await act(async () => {
      root.render(<MemoryEmbeddingSettings api={api} />);
    });
  };

  const toggle = () =>
    host.querySelector<HTMLInputElement>('[data-testid="memory-embedding-toggle"]')!;
  const field = (id: string) =>
    host.querySelector<HTMLInputElement>(`[data-testid="memory-embedding-${id}"]`)!;
  const button = (id: string) =>
    host.querySelector<HTMLButtonElement>(`[data-testid="memory-embedding-${id}"]`)!;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('defaults off and requires endpoint and model before enabling cloud embeddings', async () => {
    const api = createApi({ enabled: false, endpoint: '', model: '', hasApiKey: false });
    await render(api.api);

    expect(toggle().checked).toBe(false);
    expect(host.textContent).not.toContain('embedding.fields.endpoint.label');

    await act(async () => toggle().click());
    expect(toggle().checked).toBe(true);
    expect(field('endpoint')).not.toBeNull();
    expect(field('model')).not.toBeNull();
    expect(button('save').disabled).toBe(true);

    await act(async () => {
      setNativeValue(field('endpoint'), 'https://example.test/v1/embeddings');
      setNativeValue(field('model'), 'text-embedding-3-small');
    });
    expect(button('save').disabled).toBe(false);

    await act(async () => button('save').click());
    expect(api.setCloudEmbeddingConfig).toHaveBeenCalledWith({
      enabled: true,
      endpoint: 'https://example.test/v1/embeddings',
      model: 'text-embedding-3-small',
    });
    expect(api.setCloudEmbeddingConfig.mock.calls[0][0]).not.toHaveProperty('apiKey');
    expect(host.textContent).toContain('embedding.saved');
  });

  it('keeps the stored secret masked and disables cloud embeddings without clearing it', async () => {
    const api = createApi({
      enabled: true,
      endpoint: 'https://example.test/v1/embeddings',
      model: 'text-embedding-3-small',
      hasApiKey: true,
      apiKeyMasked: 'sk-****',
    });
    await render(api.api);

    expect(field('api-key').value).toBe('');
    expect(field('api-key').placeholder).toBe('sk-****');
    expect(toggle().checked).toBe(true);

    await act(async () => toggle().click());
    expect(api.setCloudEmbeddingConfig).toHaveBeenCalledWith({
      enabled: false,
      endpoint: 'https://example.test/v1/embeddings',
      model: 'text-embedding-3-small',
    });
    expect(host.textContent).toContain('embedding.savedOff');
    expect(host.querySelector('.memory-embedding__form')).toBeNull();
  });

  it('tests the configured endpoint with the bounded timeout and reports success', async () => {
    const api = createApi({
      enabled: true,
      endpoint: 'https://example.test/v1/embeddings',
      model: 'text-embedding-3-small',
      hasApiKey: true,
      apiKeyMasked: 'sk-****',
    });
    await render(api.api);

    await act(async () => button('test').click());
    expect(api.testCloudEmbedding).toHaveBeenCalledWith(
      {
        endpoint: 'https://example.test/v1/embeddings',
        model: 'text-embedding-3-small',
      },
      { timeoutMs: 10000 },
    );
    expect(host.textContent).toContain('embedding.test.success');
  });

  it('triggers memory reindex and reports the indexed count', async () => {
    const api = createApi({
      enabled: true,
      endpoint: 'https://example.test/v1/embeddings',
      model: 'text-embedding-3-small',
      hasApiKey: true,
      apiKeyMasked: 'sk-****',
    });
    await render(api.api);

    await act(async () => button('reindex').click());
    expect(api.reindexMemories).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('embedding.reindexSuccess');
  });

  it('offers a retry after a failed read and keeps the toggle locked while unavailable', async () => {
    const failing = createApi({ enabled: false, endpoint: '', model: '', hasApiKey: false });
    failing.getCloudEmbeddingConfig.mockRejectedValueOnce(new Error('offline'));
    await render(failing.api);

    expect(host.textContent).toContain('embedding.errors.loadFailed');
    await act(async () => {
      host.querySelector<HTMLButtonElement>('.memory-embedding__notice button')!.click();
    });
    expect(failing.getCloudEmbeddingConfig).toHaveBeenCalledTimes(2);
    expect(toggle().disabled).toBe(false);

    const unavailable = createApi({
      enabled: false,
      endpoint: '',
      model: '',
      hasApiKey: false,
    });
    unavailable.getCloudEmbeddingConfig.mockRejectedValue(
      new MemoryWorkbenchUnavailableError('memory_cloud_embedding_get_config'),
    );
    await act(async () => root.render(<MemoryEmbeddingSettings api={unavailable.api} />));
    expect(toggle().disabled).toBe(true);
    expect(host.textContent).toContain('embedding.unavailable');
  });
});
