// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetSettingsDraftRegistryForTests } from '@/infrastructure/config/settingsDraftRegistry';
import type { AIModelConfig, DefaultModelsConfig, TaskModelsConfig } from '@/infrastructure/config/types';
import { useSettingsStore } from '../../settingsStore';
import {
  buildNewProviderModels,
  buildProviderSummaries,
  isValidProviderBaseUrl,
  parseModelNameList,
} from './modelsState';
import ModelsPage from './ModelsPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getConfig: vi.fn(),
  getOptionalConfig: vi.fn(),
  updateConfig: vi.fn(),
  getConfigs: vi.fn(),
  testAIConfigConnection: vi.fn(),
  listModelsByConfig: vi.fn(),
  getModelRoutingStatus: vi.fn(),
  confirmDanger: vi.fn(),
  notify: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
  watchListeners: new Set<() => void>(),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    hasCachedConfig: () => false,
    getCachedConfig: () => undefined,
    getConfig: mocks.getConfig,
    getOptionalConfig: mocks.getOptionalConfig,
    updateConfig: mocks.updateConfig,
    watch: (_path: string, cb: () => void) => {
      mocks.watchListeners.add(cb);
      return () => mocks.watchListeners.delete(cb);
    },
    onConfigChange: () => () => undefined,
  },
}));
vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: { getConfigs: mocks.getConfigs },
}));
vi.mock('@/infrastructure/api', () => ({
  aiApi: {
    testAIConfigConnection: mocks.testAIConfigConnection,
    listModelsByConfig: mocks.listModelsByConfig,
  },
}));
vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({
  agentAPI: { getModelRoutingStatus: mocks.getModelRoutingStatus },
}));
vi.mock('@/infrastructure/confirm-dialog', () => ({ confirmDanger: mocks.confirmDanger }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks.notify }));
vi.mock('@/shared/ui/ProductBrandIcon', () => ({
  ProductBrandIcon: ({ productId }: { productId: string }) => <span data-brand={productId} />,
}));
vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => true,
  isTauriRuntime: () => false,
  isMacOSDesktopRuntime: () => false,
}));
vi.mock('@/infrastructure/peer-device/deviceSurface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/deviceSurface')>();
  const scope = { epoch: 1, surfaceId: 'local', isCurrent: () => true, assertCurrent: () => undefined, key: (...parts: string[]) => parts.join(':') };
  return { ...actual, getActiveSurfaceScope: () => scope, onSurfaceActivated: () => () => undefined };
});
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }) };
});
vi.mock('./SubscriptionSubPage', () => ({
  SubscriptionSubPage: () => <div data-testid="subscription-subpage" />,
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => <div data-testid="loading" />,
  ConfigRetryState: ({ message, onRetry }: { message: string; onRetry: () => void }) => (
    <button type="button" data-testid="retry" onClick={onRetry}>{message}</button>
  ),
}));
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Tooltip: wrap,
    Field: ({ label, children }: PropsWithChildren<{ label?: string }>) => <label>{label}{children}</label>,
    Dialog: ({ children }: PropsWithChildren) => <div role="dialog">{children}</div>,
    DialogHeader: wrap,
    DialogHeading: wrap,
    DialogHeaderActions: wrap,
    DialogDescription: ({ children }: PropsWithChildren) => <p data-dialog-desc>{children}</p>,
    DialogBody: wrap,
    DialogTitle: wrap,
    DialogFooter: wrap,
    DialogClose: () => null,
    ScrollArea: ({ children }: PropsWithChildren) => <div>{children}</div>,
    Checkbox: ({ checked, disabled, onCheckedChange, label, description }: {
      checked?: boolean; disabled?: boolean; onCheckedChange?: (checked: boolean) => void;
      label?: React.ReactNode; description?: React.ReactNode;
    }) => (
      <label>
        <input type="checkbox" checked={Boolean(checked)} disabled={disabled}
          onChange={e => onCheckedChange?.(e.target.checked)} />
        <span>{label}</span>
        {description && <small>{description}</small>}
      </label>
    ),
    StatusPill: ({ children }: PropsWithChildren) => <span data-pill>{children}</span>,
    Button: ({ children, disabled, onClick, ...rest }: React.ComponentProps<'button'> & { leadingIcon?: React.ReactNode; loading?: boolean; variant?: string; tone?: string; size?: string }) => {
      const { leadingIcon: _l, loading: _ld, variant: _v, tone: _t, size: _sz, ...btnProps } = rest;
      return <button type="button" disabled={disabled} onClick={onClick} {...btnProps}>{children}</button>;
    },
    IconButton: ({ 'aria-label': label, disabled, onClick, ...rest }: React.ComponentProps<'button'> & { icon?: React.ReactNode; loading?: boolean; variant?: string; tone?: string; size?: string }) => {
      const { icon: _i, loading: _ld, variant: _v, tone: _t, size: _sz, ...btnProps } = rest;
      return <button type="button" aria-label={label} disabled={disabled} onClick={onClick} {...btnProps} />;
    },
    Input: React.forwardRef<HTMLInputElement, React.ComponentProps<'input'> & { size?: string }>(({ size: _s, ...props }, ref) => <input ref={ref} {...props} />),
    SearchField: React.forwardRef<HTMLInputElement, {
      value: string; onValueChange: (v: string) => void; placeholder?: string; 'aria-label'?: string; size?: string;
    }>(({ value, onValueChange, placeholder, 'aria-label': label }, ref) => (
      <input ref={ref} type="search" value={value} placeholder={placeholder} aria-label={label}
        onChange={e => onValueChange(e.target.value)} />
    )),
    Switch: ({ checked, disabled, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    Select: ({ value, options, onValueChange, 'aria-label': label }: {
      value: string; options: { value: string; label: string }[]; onValueChange: (v: string) => void; 'aria-label'?: string;
    }) => (
      <div data-select={label} data-value={value}>
        {options.map(opt => (
          <button key={opt.value} type="button" data-option={opt.value} onClick={() => onValueChange(opt.value)}>
            {opt.label}
          </button>
        ))}
      </div>
    ),
    Combobox: ({ value, options, onValueChange, 'aria-label': label }: {
      value: string; options: { value: string; label: string }[]; onValueChange: (v: string) => void; 'aria-label'?: string;
    }) => (
      <div data-combobox={label} data-value={value}>
        {options.map(opt => (
          <button key={opt.value} type="button" data-option={opt.value} onClick={() => onValueChange(opt.value)}>
            {opt.label}
          </button>
        ))}
      </div>
    ),
  };
});

function sampleModels(): AIModelConfig[] {
  return [
    {
      id: 'gpt-4o',
      name: 'OpenAI - gpt-4o',
      provider: 'openai',
      model_name: 'gpt-4o',
      base_url: 'https://api.openai.com/v1',
      request_url: 'https://api.openai.com/v1/chat/completions',
      api_key: 'sk-test-1',
      enabled: true,
      category: 'multimodal',
      capabilities: ['text_chat', 'function_calling', 'image_understanding'],
      context_window: 128000,
      recommended_for: [],
      metadata: { provider_instance_id: 'inst-openai' },
    },
    {
      id: 'claude-sonnet',
      name: 'Anthropic - claude-sonnet',
      provider: 'anthropic',
      model_name: 'claude-sonnet',
      base_url: 'https://api.anthropic.com',
      request_url: 'https://api.anthropic.com/v1/messages',
      api_key: '',
      enabled: false,
      category: 'general_chat',
      capabilities: ['text_chat', 'function_calling'],
      context_window: 200000,
      recommended_for: [],
      metadata: { provider_instance_id: 'inst-anthropic' },
    },
  ];
}

describe('v2/models pure helpers', () => {
  it('groups provider summaries, parses model lists, validates URLs and creates new records', () => {
    const models = sampleModels();
    const summaries = buildProviderSummaries(models);
    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({ key: 'inst-openai', host: 'api.openai.com', enabledCount: 1, totalCount: 1, hasKey: true });
    expect(summaries[1]).toMatchObject({ key: 'inst-anthropic', hasKey: false, enabledCount: 0 });
    expect(parseModelNameList('a, b\nc，a')).toEqual(['a', 'b', 'c']);
    expect(isValidProviderBaseUrl('https://api.example.com/v1')).toBe(true);
    expect(isValidProviderBaseUrl('ftp://api.example.com')).toBe(false);
    const created = buildNewProviderModels({
      existingModels: models,
      providerName: 'Demo',
      format: 'openai',
      baseUrl: 'https://demo.example/v1/',
      apiKey: 'secret',
      modelNames: ['m1', 'm1', 'm2'],
    });
    expect(created).toHaveLength(2);
    expect(created[0].request_url).toBe('https://demo.example/v1/chat/completions');
    expect(created[0].metadata?.provider_instance_id).toBe(created[1].metadata?.provider_instance_id);
  });
});

describe('ModelsPage v2', () => {
  let host: HTMLDivElement;
  let root: Root;
  let store: {
    models: AIModelConfig[];
    defaults: DefaultModelsConfig;
    tasks: TaskModelsConfig;
    ttft: number | null;
    idle: number | null;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resetSettingsDraftRegistryForTests();
    useSettingsStore.setState({
      ...useSettingsStore.getInitialState(),
      activePageId: 'ai.models',
      location: undefined,
    });
    store = {
      models: sampleModels(),
      defaults: { primary: 'gpt-4o', fast: null, economy: null, image_understanding: null },
      tasks: { session_title: { kind: 'fixed', model_id: 'fast' }, git_commit: { kind: 'fixed', model_id: 'fast' } },
      ttft: 90,
      idle: 120,
    };
    mocks.getConfig.mockImplementation(async (path: string) => {
      if (path === 'ai.models') return store.models;
      if (path === 'ai.stream_ttft_timeout_secs') return store.ttft;
      if (path === 'ai.stream_idle_timeout_secs') return store.idle;
      return null;
    });
    mocks.getOptionalConfig.mockImplementation(async (path: string) => {
      if (path === 'ai.default_models') return store.defaults;
      if (path === 'ai.task_models') return store.tasks;
      return null;
    });
    mocks.updateConfig.mockImplementation(async (path: string, updater: (cur: unknown) => unknown) => {
      if (path === 'ai.models') { store.models = updater(store.models) as AIModelConfig[]; return store.models; }
      if (path === 'ai.default_models') { store.defaults = updater(store.defaults) as DefaultModelsConfig; return store.defaults; }
      if (path === 'ai.task_models') { store.tasks = updater(store.tasks) as TaskModelsConfig; return store.tasks; }
      return updater(null);
    });
    mocks.getConfigs.mockImplementation(async () => ({
      'ai.stream_ttft_timeout_secs': store.ttft,
      'ai.stream_idle_timeout_secs': store.idle,
    }));
    mocks.getModelRoutingStatus.mockResolvedValue({ apiVersion: 1 });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetSettingsDraftRegistryForTests();
  });

  const render = () => act(async () => { root.render(<ModelsPage navigationRequestId={1} />); });

  it('renders routing, provider drill rows, pool/subscription rows and blur-commit timeouts without a Save bar', async () => {
    await render();
    expect(host.querySelector('[data-setting-row="models.primary"]')).not.toBeNull();
    expect(host.querySelector('[data-setting-row="models.sessionTitle"]')).not.toBeNull();
    expect(host.querySelector('[data-drill="provider:inst-openai"]')).not.toBeNull();
    expect(host.querySelector('[data-drill="provider:inst-anthropic"]')).not.toBeNull();
    expect(host.querySelector('[data-drill="models.pool"]')).not.toBeNull();
    expect(host.querySelector('[data-drill="models.subscriptions"]')).not.toBeNull();
    expect(host.querySelector('#settings-section-stream-timeouts')).not.toBeNull();
    expect(host.querySelector('[data-setting-row="stream-timeouts"] input')).not.toBeNull();
    expect(host.querySelector('[data-setting-row="models.idle"] input')).not.toBeNull();
    expect(Array.from(host.querySelectorAll('button')).some(b => /^save$/i.test(b.textContent?.trim() ?? ''))).toBe(false);
  });

  it('drills into a provider sub-page, toggles a model switch, and returns with focus-restore metadata', async () => {
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-openai"]')!.click());
    expect(host.querySelector('[data-settings-v2-subpage="provider:inst-openai"]')).not.toBeNull();
    const toggle = host.querySelector<HTMLInputElement>('input[role="switch"]')!;
    await act(async () => toggle.click());
    expect(store.models[0].enabled).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-settings-back]')!.click());
    expect(useSettingsStore.getState().location).toMatchObject({ restore: true, rowId: 'provider:inst-openai' });
  });

  it('filters models inside the Model Pool sub-page by search text and capability pill', async () => {
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="models.pool"]')!.click());
    expect(host.querySelectorAll('[data-testid="settings-model-row"]')).toHaveLength(2);
    const visionBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('.sv-models-filter'))
      .find(b => b.textContent === 'Vision')!;
    await act(async () => visionBtn.click());
    expect(host.querySelectorAll('[data-testid="settings-model-row"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="settings-model-row"]')?.textContent).toContain('gpt-4o');
  });

  it('validates stream timeout inline and reverts on Escape without writing', async () => {
    await render();
    const ttft = host.querySelector<HTMLInputElement>('[data-testid="settings-stream-ttft-timeout"]')!;
    expect(ttft.value).toBe('90');
    act(() => {
      ttft.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(ttft, '3');
      ttft.dispatchEvent(new Event('input', { bubbles: true }));
      ttft.blur();
    });
    expect(ttft.getAttribute('aria-invalid')).toBe('true');
    expect(host.querySelector('[data-setting-row="stream-timeouts"] [role="alert"]')?.textContent).toContain('5–1800');
    act(() => {
      ttft.focus();
      ttft.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(ttft.value).toBe('90');
    expect(ttft.getAttribute('aria-invalid')).toBe('false');
  });

  it('rejects blank API key updates and isolates clearing credentials behind confirmDanger', async () => {
    mocks.confirmDanger.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-openai"]')!.click());
    const updateBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Update key')!;
    await act(async () => updateBtn.click());
    const input = host.querySelector<HTMLInputElement>('[role="dialog"] input[type="password"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '   ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === 'Save')!;
    expect(saveBtn.disabled).toBe(true);
    expect(store.models[0].api_key).toBe('sk-test-1');

    const cancelBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === 'Cancel')!;
    await act(async () => cancelBtn.click());
    const clearBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Clear key')!;
    await act(async () => clearBtn.click());
    expect(mocks.confirmDanger).toHaveBeenCalledTimes(1);
    expect(store.models[0].api_key).toBe('sk-test-1');

    await act(async () => clearBtn.click());
    expect(store.models[0].api_key).toBe('');
  });

  const setInputValue = (input: HTMLInputElement, value: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('adds single and comma-separated models with inherited provider config and deduplication', async () => {
    store.models = [
      {
        id: 'claude-base',
        name: 'claude',
        provider: 'openai',
        model_name: 'gpt-6.3-astra',
        base_url: 'https://claude.example/v1',
        request_url: 'https://claude.example/v1/chat/completions',
        api_key: 'sk-inherited',
        auth: { type: 'api_key' },
        custom_headers: { 'X-Tenant': 'alpha' },
        custom_headers_mode: 'merge',
        skip_ssl_verify: true,
        custom_request_body: '{"tier":"pro"}',
        custom_request_body_mode: 'merge',
        responses_defaults: { transport: 'http', context: 'full' },
        inline_think_in_text: true,
        enabled: true,
        category: 'general_chat',
        capabilities: ['text_chat', 'function_calling'],
        context_window: 200000,
        recommended_for: [],
        metadata: { provider_instance_id: 'inst-claude', provider_template_id: 'openai' },
      },
    ];
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-claude"]')!.click());
    const input = host.querySelector<HTMLInputElement>('input[placeholder*="comma"]')!;
    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Add')!;

    setInputValue(input, 'model-a');
    await act(async () => addBtn.click());
    expect(store.models).toHaveLength(2);
    expect(store.models[1]).toMatchObject({
      name: 'claude',
      model_name: 'model-a',
      api_key: 'sk-inherited',
      auth: { type: 'api_key' },
      custom_headers: { 'X-Tenant': 'alpha' },
      custom_headers_mode: 'merge',
      skip_ssl_verify: true,
      custom_request_body: '{"tier":"pro"}',
      custom_request_body_mode: 'merge',
      responses_defaults: { transport: 'http', context: 'full' },
      inline_think_in_text: true,
      metadata: { provider_instance_id: 'inst-claude', provider_template_id: 'openai' },
    });

    setInputValue(input, 'model-b');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(store.models.map(m => m.model_name)).toEqual(['gpt-6.3-astra', 'model-a', 'model-b']);

    setInputValue(input, 'model-a, model-c，model-b, model-d');
    await act(async () => addBtn.click());
    expect(store.models.map(m => m.model_name)).toEqual(['gpt-6.3-astra', 'model-a', 'model-b', 'model-c', 'model-d']);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Added 2');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('skipped 2');

    // Multiline paste is normalized to comma-separated items before <input> strips newlines.
    setInputValue(input, '');
    act(() => {
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as Event & {
        clipboardData: { getData: (type: string) => string };
      };
      pasteEvent.clipboardData = { getData: () => 'model-e\nmodel-f\r\nmodel-a' };
      input.dispatchEvent(pasteEvent);
    });
    await act(async () => addBtn.click());
    expect(store.models.map(m => m.model_name)).toEqual([
      'gpt-6.3-astra', 'model-a', 'model-b', 'model-c', 'model-d', 'model-e', 'model-f',
    ]);
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Added 2');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('skipped 1');
  });

  it('shows real inline error alert when saving a model fails and resets loading state', async () => {
    mocks.updateConfig.mockRejectedValueOnce(new Error('Invalid ai selectors: bad task_models'));
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-openai"]')!.click());
    const input = host.querySelector<HTMLInputElement>('input[placeholder*="comma"]')!;
    const addBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === 'Add')!;
    setInputValue(input, 'gpt-4.1');
    await act(async () => addBtn.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Invalid ai selectors: bad task_models');
    expect(addBtn.disabled).toBe(false);
    expect(store.models).toHaveLength(2);
  });

  it('discovers remote models, filters via search, multi-selects and batch-adds new models', async () => {
    store.models[0] = {
      ...store.models[0],
      custom_headers: { 'X-Org': 'flint' },
      custom_headers_mode: 'merge',
      skip_ssl_verify: true,
    };
    mocks.listModelsByConfig.mockResolvedValueOnce([
      { id: 'gpt-4o', display_name: 'GPT 4o Existing', context_window: 128000 },
      { id: 'gpt-4.1-mini', display_name: 'GPT 4.1 Mini', context_window: 256000 },
      { id: 'o4-mini', display_name: 'o4 mini' },
    ]);
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-openai"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="settings-provider-fetch-models"]')!.click());

    expect(mocks.listModelsByConfig).toHaveBeenCalledWith({
      base_url: 'https://api.openai.com/v1',
      api_key: 'sk-test-1',
      provider: 'openai',
      custom_headers: { 'X-Org': 'flint' },
      custom_headers_mode: 'merge',
      skip_ssl_verify: true,
    });
    const existingRow = host.querySelector('[data-testid="discovery-model-item"][data-model-id="gpt-4o"]')!;
    expect(existingRow.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true);
    expect(existingRow.textContent).toContain('Added');

    const search = host.querySelector<HTMLInputElement>('[role="dialog"] input[type="search"]')!;
    setInputValue(search, 'mini');
    const items = host.querySelectorAll('[data-testid="discovery-model-item"]');
    expect(items).toHaveLength(2);
    for (const row of Array.from(items)) {
      await act(async () => row.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    }
    const confirmBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'))
      .find(b => b.textContent?.includes('Add selected (2)'))!;
    await act(async () => confirmBtn.click());
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const addedMini = store.models.find(m => m.model_name === 'gpt-4.1-mini');
    const addedO4 = store.models.find(m => m.model_name === 'o4-mini');
    expect(addedMini).toMatchObject({ context_window: 256000, api_key: 'sk-test-1', skip_ssl_verify: true });
    expect(addedO4).toMatchObject({ api_key: 'sk-test-1', skip_ssl_verify: true });
  });

  it('shows inline error in discovery dialog when remote fetch fails and supports retry', async () => {
    mocks.listModelsByConfig
      .mockRejectedValueOnce(new Error('HTTP 401 unauthorized'))
      .mockResolvedValueOnce([{ id: 'gpt-4.1-nano' }]);
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>('[data-drill="provider:inst-openai"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="settings-provider-fetch-models"]')!.click());
    expect(host.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('HTTP 401 unauthorized');
    const retryBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(b => b.textContent === 'Retry')!;
    await act(async () => retryBtn.click());
    expect(host.querySelector('[data-testid="discovery-model-item"][data-model-id="gpt-4.1-nano"]')).not.toBeNull();
  });
});
