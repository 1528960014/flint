/**
 * @vitest-environment jsdom
 */

import { activateSurface, getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { act, cloneElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSelector, type ModelSelectorAvailability } from './ModelSelector';
import { DefaultModelConfig } from '@/infrastructure/config/components/DefaultModelConfig';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getRecentReasoningPreset } from '../utils/reasoningPresets';
import { useConfirmDialogStore } from '@/infrastructure/confirm-dialog';
import { notificationStore } from '@/shared/notification-system';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import { quickActions } from '@/shared/services/ide-control';
import type { AIModelCatalog } from '@/infrastructure/api/service-api/AIApi';
import type { AIModelConfig, DefaultModelsConfig } from '@/infrastructure/config/types';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const routingHost = vi.hoisted(() => ({ apiVersion: 1, available: true as boolean | undefined, mode: 'manual' as 'manual' | 'smart',
  defaultMode: 'manual' as 'manual' | 'smart', ready: false, connected: null, issue: null as string | null,
  summaryEnabled: false, subagentModel: 'primary', estimatedTokenBudgetSupported: true }));

const poolApiMocks = vi.hoisted(() => ({
  supported: false,
  btwSupported: true,
  select: vi.fn(),
  target: vi.fn(),
  list: vi.fn(),
  status: vi.fn(),
}));
vi.mock('@/infrastructure/api/service-api/ModelPoolAPI', async importOriginal => ({
  ...await importOriginal<typeof import('@/infrastructure/api/service-api/ModelPoolAPI')>(),
  supportsModelPools: () => poolApiMocks.supported,
  supportsBtwModelPools: () => poolApiMocks.supported && poolApiMocks.btwSupported,
  modelPoolAPI: { list: poolApiMocks.list, status: poolApiMocks.status, select: poolApiMocks.select, target: poolApiMocks.target },
}));
beforeEach(() => {
  poolApiMocks.supported = false;
  poolApiMocks.btwSupported = true;
  poolApiMocks.target.mockReset().mockImplementation(async ({ sessionId }) => ({ sessionId, selection: { kind: 'model', model_ref: 'acme-fast' }, reasoningPreset: null }));
  poolApiMocks.select.mockReset().mockImplementation(async (_request, selection) => {
    const target = { selection, sessionId: _request.sessionId, reasoningPreset: null };
    poolApiMocks.target.mockResolvedValue(target);
    return target;
  });
  poolApiMocks.list.mockResolvedValue({ version: 1, pools: [] });
  poolApiMocks.status.mockResolvedValue([]);
});

const aiApiMocks = vi.hoisted(() => ({
  getModelCatalog: vi.fn(),
  onModelCatalogUpdated: vi.fn(),
}));

const flowChatStoreMocks = vi.hoisted(() => {
  type TestSession = {
    sessionId?: string;
    sessionKind?: string;
    agentBackedTransient?: boolean;
    isTransient?: boolean;
    dialogTurns?: unknown[];
    draft?: { workspaceId: string; phase: 'editing'; turnId: string; modelRouting?: 'manual' | 'smart' };
    config: { agentType?: string; modelName?: string; reasoningPreset?: string;
      modelPoolId?: string; modelPoolSelectionPending?: boolean };
  };
  const sessions = new Map<string, TestSession>();
  const subscribers = new Set<() => void>();
  const configChangeListeners = new Set<(path: string) => void>();
  const store = {
    getState: () => ({ sessions }),
    setState: vi.fn((update: (state: { sessions: typeof sessions }) => { sessions: typeof sessions }) => {
      const next = new Map(update({ sessions }).sessions);
      sessions.clear(); next.forEach((session, id) => sessions.set(id, session));
      subscribers.forEach(callback => callback());
    }),
    subscribe: vi.fn((callback: () => void) => {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    }),
    subscribeSelector: vi.fn((_selector: unknown, callback: () => void) => {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    }),
    updateSessionModelPool: vi.fn(),
    markBtwModelSelectionExplicit: vi.fn(),
    updateSessionModelName: vi.fn(),
    updateSessionReasoningPreset: vi.fn(),
    updateSessionMaxContextTokens: vi.fn(),
    updateAcpContextUsage: vi.fn(),
  };
  return { sessions, subscribers, configChangeListeners, store };
});

vi.mock('@/infrastructure/api/service-api/AIApi', () => ({
  aiApi: aiApiMocks,
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => ({ t }) };
});

vi.mock('@/infrastructure/runtime/environment', () => ({
  isTauriRuntime: () => true,
  isDesktopRuntime: () => true,
}));

vi.mock('@openbitfun/ui', async importOriginal => ({
  ...await importOriginal<typeof import('@openbitfun/ui')>(),
  Tooltip: ({ children, content, disabled }: {
    children: React.ReactElement<{ 'data-tooltip'?: string }>;
    content?: React.ReactNode;
    disabled?: boolean;
  }) => cloneElement(children, {
    'data-tooltip': !disabled && typeof content === 'string' ? content : undefined,
  }),
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getConfigs: vi.fn(),
    getConfig: vi.fn(),
    onConfigChange: vi.fn((listener: (path: string) => void) => {
      flowChatStoreMocks.configChangeListeners.add(listener);
      return () => flowChatStoreMocks.configChangeListeners.delete(listener);
    }),
    setConfig: vi.fn(async () => undefined),
    updateConfig: vi.fn(),
  },
}));

vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({
  agentAPI: { updateSessionModel: vi.fn(async () => undefined), getModelRoutingStatus: vi.fn() },
}));

vi.mock('@/infrastructure/api/service-api/ACPClientAPI', () => ({
  ACPClientAPI: {
    getSessionOptions: vi.fn(),
    onSessionOptionsChanged: vi.fn(() => () => undefined),
  },
}));

vi.mock('../services/flow-chat-manager/SessionModule', () => ({
  getModelMaxTokens: vi.fn(async () => 128_000),
}));

vi.mock('@/infrastructure/event-bus', () => ({
  globalEventBus: { emit: vi.fn(), on: vi.fn(), off: vi.fn() },
}));

vi.mock('../store/FlowChatStore', () => ({
  FlowChatStore: { getInstance: () => flowChatStoreMocks.store },
}));

const model = (
  id: string,
  providerName: string,
  providerInstanceId: string | undefined,
  baseUrl: string,
) => ({
  id,
  name: providerName,
  model_name: `${id}-native`,
  provider: 'openai',
  base_url: baseUrl,
  enabled: true,
  category: 'text',
  capabilities: ['text_chat'],
  ...(providerInstanceId
    ? { metadata: { provider_instance_id: providerInstanceId } }
    : {}),
});

const CATALOG_MODELS = [
  model('acme-fast', 'Acme', 'provider-acme', 'https://acme.test/v1'),
  model('acme-deep', 'Acme', 'provider-acme', 'https://acme.test/v1'),
  model('umbra-main', 'Umbra', 'provider-umbra', 'https://umbra.test/v1'),
];

const providerRows = () => Array.from(
  document.body.querySelectorAll<HTMLButtonElement>(
    '[data-testid="chat-model-selector-provider"]',
  ),
);

const modelOption = (modelId: string) => document.body.querySelector<HTMLButtonElement>(
  `[data-testid="chat-model-selector-option"][data-model-id="${modelId}"]`,
) ?? document.body.querySelector<HTMLButtonElement>(`[data-testid="chat-model-selector-${modelId}-action"]`);

describe('ModelSelector provider levels', () => {
  let container: HTMLDivElement;
  let root: Root;

  const openSettingsMenu = async () => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>(
        '[data-testid="chat-model-selector-btn"]',
      )?.click();
    });
  };

  const openMenu = async () => openModelList();

  const openModelList = async () => {
    if (container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded') !== 'true') {
      await openSettingsMenu();
    }
    const entry = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-model"]',
    );
    if (entry) await act(async () => entry.click());
  };

  const reopenModelList = async () => {
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-btn"]')!;
    if (trigger.getAttribute('aria-expanded') === 'true') await act(async () => trigger.click());
    await openModelList();
  };

  const searchInput = () => document.body.querySelector<HTMLInputElement>('[data-testid="chat-model-selector-search-input"]')!;
  const searchFor = async (query: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(searchInput(), query);
      searchInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  const smartToggle = () => document.body.querySelector<HTMLInputElement>('[data-testid="model-routing-toggle"]')!;
  const toggleSmart = async () => {
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(smartToggle()).not.toBeNull();
    }, { timeout: 5000 });
    await act(async () => smartToggle().click());
  };

  const openProvider = async (providerKey: string) => {
    if (!document.body.querySelector('[data-testid="chat-model-selector-channel"]')) await openModelList();
    const channel = document.body.querySelector<HTMLButtonElement>(
      `[data-testid="chat-model-selector-channel"][data-channel-key="${providerKey}"]`,
    );
    if (channel) await act(async () => channel.click());
  };

  const optionsPanel = () => document.body.querySelector<HTMLElement>(
    '[data-testid="chat-model-selector-options"]',
  );

  let observed: ModelSelectorAvailability;
  const onAvailability = (value: ModelSelectorAvailability) => { observed = value; };
  const renderSelector = async (
    models: unknown[] = CATALOG_MODELS,
    modeModel = 'primary',
    sessionId?: string,
    defaultModels: DefaultModelsConfig = { primary: 'acme-fast', fast: 'umbra-main' },
  ) => {
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': models,
      'ai.default_models': defaultModels,
      'ai.model_routing': { default_mode: routingHost.defaultMode, router_model_id: null, tokenizer_path: '', simple_threshold: .75, timeout_ms: 10000, summary_enabled: false },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: modeModel }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });

    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          onAvailabilityChange={onAvailability}
          sessionId={sessionId}
          reasoningTriggerPresentation="label"
        />,
      );
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    activateSurface('local');
    Object.assign(routingHost, { available: true, mode: 'manual', defaultMode: 'manual', ready: false, issue: null, subagentModel: 'primary' });
    vi.mocked(agentAPI.getModelRoutingStatus).mockReset().mockImplementation(async () => ({ ...routingHost }));
    vi.mocked(configManager.getConfig).mockReset().mockResolvedValue({ enabled: false, base_url: '', api_key: '' });
    vi.mocked(configManager.getConfigs).mockReset();
    vi.mocked(configManager.setConfig).mockReset().mockImplementation(async (path, value) => {
      if (path === 'ai.model_routing.default_mode') routingHost.defaultMode = value as 'manual' | 'smart';
      if (path === 'ai.model_routing.subagent_model') routingHost.subagentModel = value as string;
    });
    vi.mocked(configManager.updateConfig).mockReset().mockImplementation(async (path, update) => {
      const config = await configManager.getConfigs(['ai.models', 'ai.default_models']);
      const result = update(config[path]);
      vi.mocked(configManager.getConfigs).mockResolvedValue({ ...config, [path]: result });
      return result;
    });
    aiApiMocks.getModelCatalog.mockReset();
    vi.mocked(agentAPI.updateSessionModel).mockReset().mockImplementation(async request => {
      if (request.routingMode) routingHost.mode = request.routingMode as 'manual' | 'smart';
      poolApiMocks.target.mockResolvedValue({ sessionId: request.sessionId, selection: { kind: 'model', model_ref: request.modelName }, reasoningPreset: request.reasoningPreset ?? null, reasoningModelId: request.reasoningPreset ? request.expectedDeploymentId : undefined });
    });
    notificationStore.clearActiveNotifications();
    notificationStore.clearHistory();
    flowChatStoreMocks.store.updateSessionModelPool.mockReset().mockImplementation((sessionId: string, poolId?: string, _binding?: unknown, pending = false) => {
      const session = flowChatStoreMocks.sessions.get(sessionId);
      if (session) Object.assign(session.config, { modelPoolId: poolId, modelPoolSelectionPending: pending });
      flowChatStoreMocks.subscribers.forEach(callback => callback());
    });
    flowChatStoreMocks.sessions.clear();
    flowChatStoreMocks.subscribers.clear();
    flowChatStoreMocks.configChangeListeners.clear();
    flowChatStoreMocks.store.updateSessionModelName.mockImplementation((sessionId: string, modelName: string) => {
      const session = flowChatStoreMocks.sessions.get(sessionId);
      if (session) session.config.modelName = modelName;
      flowChatStoreMocks.subscribers.forEach(callback => callback());
    });
    flowChatStoreMocks.store.updateSessionReasoningPreset.mockImplementation((sessionId: string, preset?: string) => {
      const session = flowChatStoreMocks.sessions.get(sessionId);
      if (session) session.config.reasoningPreset = preset;
      flowChatStoreMocks.subscribers.forEach(callback => callback());
    });
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
      clear: () => storage.clear(),
      key: (index: number) => [...storage.keys()][index] ?? null,
      get length() { return storage.size; },
    });
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [],
    });
    aiApiMocks.onModelCatalogUpdated.mockImplementation(() => () => undefined);
    class TestResizeObserver {
      observe() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', TestResizeObserver);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    useConfirmDialogStore.getState().cancel();
    notificationStore.clearActiveNotifications();
    notificationStore.clearHistory();
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('searches selectable models across providers without changing the selection while typing', async () => {
    await renderSelector([
      ...CATALOG_MODELS,
      { ...model('disabled-model', 'Hidden', 'disabled-provider', 'https://hidden.test'), enabled: false },
      { ...model('image-model', 'Images', 'image-provider', 'https://images.test'), category: 'multimodal', capabilities: ['image_understanding'] },
    ]);
    await openModelList();
    await act(async () => searchInput().focus());
    expect(document.activeElement).toBe(searchInput());
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(3);
    expect(modelOption('disabled-model')).toBeNull();
    expect(modelOption('image-model')).toBeNull();
    expect(modelOption('acme-fast')?.getAttribute('aria-checked')).toBe('true');
    expect(modelOption('acme-fast')?.querySelector('[data-openbitfun-part="label"]')?.textContent).toBe('acme-fast-native');
    expect(modelOption('acme-fast')?.querySelector('[data-openbitfun-part="metadata"]')).toBeNull();

    await searchFor('  ACME deep  ');
    expect(document.activeElement).toBe(searchInput());
    expect(modelOption('acme-deep')?.textContent).toContain('acme-deep-native');
    expect(modelOption('acme-deep')?.querySelector('[data-openbitfun-part="label"]')?.textContent).toBe('acme-deep-native');
    expect(modelOption('acme-deep')?.querySelector('[data-openbitfun-part="metadata"]')).toBeNull();
    expect(modelOption('acme-fast')).toBeNull();
    expect(modelOption('umbra-main')).toBeNull();
    await searchFor('deep');
    expect(modelOption('acme-deep')?.textContent).toBe('acme-deep-native');
    await searchFor('Umbra');
    expect(modelOption('umbra-main')).not.toBeNull();
    expect(modelOption('umbra-main')?.querySelector('[data-openbitfun-part="label"]')?.textContent).toBe('umbra-main-native');
    expect(modelOption('acme-deep')).toBeNull();
    await searchFor('  ');
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(3);
    expect(configManager.setConfig).not.toHaveBeenCalled();
  });

  it('keeps text editing inside search and supports keyboard selection and return focus', async () => {
    await renderSelector();
    await openModelList();
    await act(async () => searchInput().focus());
    await searchFor('deep');
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      await act(async () => searchInput().dispatchEvent(event));
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(searchInput());
    }
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(modelOption('acme-deep'));
    await act(async () => modelOption('acme-deep')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(searchInput());
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(configManager.setConfig).toHaveBeenCalledExactlyOnceWith('ai.agent_model_selections.mode', { kind: 'model', model_ref: 'acme-deep' });
    expect(document.body.querySelector('[data-testid="chat-model-selector-search-input"]')).toBeNull();
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]'));
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('focuses and scrolls the selected model when opening a long list', async () => {
    const previousScroll = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    try {
      const models = Array.from({ length: 24 }, (_, index) => model(`model-${index}`, 'Acme', 'provider-acme', 'https://acme.test/v1'));
      await renderSelector(models, 'model-23');
      await openModelList();
      const selected = modelOption('model-23');
      expect(document.activeElement).toBe(selected);
      expect(selected?.getAttribute('aria-checked')).toBe('true');
      expect(scrollIntoView.mock.contexts).toContain(selected);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    } finally {
      if (previousScroll) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', previousScroll);
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    }
  });

  it('shows all selectable models in a unified list with a search input', async () => {
    await renderSelector();
    await openModelList();
    const results = document.body.querySelector('[data-testid="chat-model-selector-results"]')!;
    expect(results.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(3);
    expect(modelOption('acme-fast')).not.toBeNull();
    expect(modelOption('umbra-main')).not.toBeNull();
    expect(document.body.querySelector('.openbitfun-model-selector__search-input')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-quick-actions"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-provider-filter"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-actions-divider"]')).toBeNull();
    const picker = document.body.querySelector('[data-testid="chat-model-selector-options"]')!;
    for (const icon of ['gem', 'rocket', 'battery-full', 'galaxy']) {
      expect(picker.querySelector(`.lucide-${icon}`)).toBeNull();
    }
    expect(document.body.querySelector('[data-testid="chat-model-selector-option"] [data-openbitfun-part="metadata"]')).toBeNull();
    expect(modelOption('umbra-main')?.querySelector('.openbitfun-model-selector__option-title')?.getAttribute('title')).toBe('umbra-main-native');
    expect(configManager.setConfig).not.toHaveBeenCalled();
  });

  it('shows empty results, ignores IME confirmation and resets the query after leaving search', async () => {
    await renderSelector();
    await openModelList();
    await act(async () => searchInput().focus());
    await searchFor('does-not-exist');
    expect(document.body.querySelector('[data-testid="chat-model-selector-search-empty"]')?.textContent).toBe('modelSelector.noSearchResults');
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(configManager.setConfig).not.toHaveBeenCalled();
    await searchFor('deep');
    for (const key of ['Enter', 'Escape', 'ArrowDown']) {
      await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true })));
      expect(document.activeElement).toBe(searchInput());
    }
    expect(configManager.setConfig).not.toHaveBeenCalled();
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(searchInput());
    expect(searchInput().value).toBe('');
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(3);
    await act(async () => searchInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]'));
  });

  it('keeps loading feedback through configuration and catalog loading, then focuses the ready card', async () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    let resolveConfig!: (config: Record<string, unknown>) => void;
    let resolveCatalog!: (catalog: AIModelCatalog) => void;
    vi.mocked(configManager.getConfigs).mockReturnValueOnce(new Promise(resolve => {
      resolveConfig = resolve;
    }));
    aiApiMocks.getModelCatalog.mockReturnValueOnce(new Promise<AIModelCatalog>(resolve => {
      resolveCatalog = resolve;
    }));
    await renderSelector();

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-btn"]')!;
    expect(trigger.disabled).toBe(false);
    expect(trigger.getAttribute('aria-busy')).toBe('true');
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      vi.advanceTimersToNextFrame();
    });
    const menu = document.body.querySelector('[data-testid="chat-model-selector-menu"]')!;
    const loadingState = () => menu.querySelector('[data-testid="chat-model-selector-loading"]');
    expect(loadingState()?.getAttribute('role')).toBe('status');
    expect(loadingState()?.textContent).toContain('modelSelector.status.loading');
    expect(loadingState()?.querySelector('[data-openbitfun-component="spinner"]')).not.toBeNull();
    expect(menu.querySelector('[data-testid="chat-model-selector-settings-model"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await act(async () => resolveConfig({
      'ai.models': CATALOG_MODELS,
      'ai.default_models': { primary: 'acme-fast' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'primary' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    }));
    expect(aiApiMocks.getModelCatalog).toHaveBeenCalledTimes(1);
    expect(loadingState()).not.toBeNull();
    expect(menu.getAttribute('aria-busy')).toBe('true');

    await act(async () => resolveCatalog({ version: 1, models: [] }));
    await act(async () => { vi.advanceTimersToNextFrame(); });
    const modelField = menu.querySelector('[data-testid="chat-model-selector-settings-model"]');
    expect(loadingState()).toBeNull();
    expect(modelField?.textContent).toContain('acme-fast-native');
    expect(trigger.hasAttribute('aria-busy')).toBe(false);
    expect(menu.hasAttribute('aria-busy')).toBe(false);
    expect(document.activeElement).toBe(modelField);
  });

  it.each(['configuration', 'catalog'])('leaves loading when the %s request fails', async source => {
    let rejectLoad!: (error: Error) => void;
    const pending = new Promise<never>((_resolve, reject) => { rejectLoad = reject; });
    if (source === 'configuration') {
      vi.mocked(configManager.getConfigs).mockReturnValueOnce(pending);
    } else {
      aiApiMocks.getModelCatalog.mockReturnValueOnce(pending);
    }
    await renderSelector();
    await openSettingsMenu();
    expect(document.body.querySelector('[data-testid="chat-model-selector-loading"]')).not.toBeNull();

    await act(async () => rejectLoad(new Error('Host offline')));
    expect(document.body.querySelector('[data-testid="chat-model-selector-loading"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.hasAttribute('aria-busy')).toBe(false);
    const modelField = document.body.querySelector('[data-testid="chat-model-selector-settings-model"]');
    expect(modelField?.textContent).toContain(source === 'configuration'
      ? 'modelSelector.status.loadError' : 'acme-fast-native');
  });

  it('preserves model information during a catalog refresh', async () => {
    await renderSelector();
    await openSettingsMenu();
    const modelField = document.body.querySelector('[data-testid="chat-model-selector-settings-model"]');
    let resolveCatalog!: (catalog: AIModelCatalog) => void;
    aiApiMocks.getModelCatalog.mockReturnValueOnce(new Promise<AIModelCatalog>(resolve => {
      resolveCatalog = resolve;
    }));
    await act(async () => { aiApiMocks.onModelCatalogUpdated.mock.calls[0][0](); });

    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.hasAttribute('aria-busy')).toBe(false);
    expect(document.body.querySelector('[data-testid="chat-model-selector-loading"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]')).toBe(modelField);
    expect(modelField?.textContent).toContain('acme-fast-native');

    await act(async () => resolveCatalog({ version: 2, models: [] }));
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.hasAttribute('aria-busy')).toBe(false);
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]')).toBe(modelField);
  });

  it('opens a settings homepage with context, effort and model rows', async () => {
    flowChatStoreMocks.sessions.set('session-a', {
      config: {
        agentType: 'Standard',
        modelName: 'umbra-main',
        reasoningPreset: 'high',
      },
    });
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'umbra-main',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: [
            { id: 'medium', label: 'Medium', order: 10, source: 'models_dev', actions: [{ type: 'effort', value: 'medium' }] },
            { id: 'high', label: 'High', order: 20, source: 'models_dev', actions: [{ type: 'effort', value: 'high' }] },
          ],
        },
      }],
    });

    await renderSelector(CATALOG_MODELS, 'primary', 'session-a');
    await openSettingsMenu();

    const settings = document.body.querySelector(
      '[data-testid="chat-model-selector-settings"]',
    );
    expect(settings).not.toBeNull();
    expect(Array.from(settings!.querySelectorAll('[data-testid]'))
      .map(element => element.getAttribute('data-testid'))
      .filter(id => ['chat-model-selector-settings-fast', 'chat-model-selector-settings-context', 'chat-model-selector-settings-reasoning', 'chat-model-selector-settings-model'].includes(id!)))
      .toEqual(['chat-model-selector-settings-context', 'chat-model-selector-settings-reasoning', 'chat-model-selector-settings-model']);
    expect(settings?.querySelector('[role="separator"]')).toBeNull();
    expect(settings?.querySelector(
      '[data-testid="chat-model-selector-settings-model"]',
    )?.textContent).toContain('umbra-main-native');
    expect(settings?.querySelector('[data-testid="chat-model-selector-settings-provider"]')).toBeNull();
    expect(settings?.querySelector('[data-testid="chat-model-selector-settings-mode"]')).toBeNull();
    expect(optionsPanel()).toBeNull();
    expect(settings?.querySelector(
      '[data-testid="chat-model-selector-settings-reasoning"]',
    )?.textContent).toContain('reasoningSelector.levels.high');
    expect(settings?.querySelectorAll('button[role="menuitem"]')).toHaveLength(3);
    expect(settings?.querySelector('.openbitfun-model-selector__mode-footer')).toBeNull();
    expect(settings?.querySelector('.openbitfun-reasoning-control__title')).toBeNull();
    expect(settings?.textContent).not.toContain('modelSelector.fastMode');
    expect(settings?.querySelector(
      '[data-testid="chat-model-selector-settings-reset"]',
    )).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-btn"]',
    );
    const reasoningSummary = container.querySelector(
      '[data-testid="chat-model-selector-trigger-reasoning"]',
    );
    const dropdownIndicator = trigger?.querySelector(
      '[data-testid="chat-model-selector-dropdown-indicator"]',
    );
    expect(reasoningSummary?.textContent).toContain('reasoningSelector.levels.high');
    expect(dropdownIndicator).not.toBeNull();
    expect(trigger?.contains(reasoningSummary)).toBe(false);
    expect(reasoningSummary?.querySelector('[data-testid="chat-reasoning-preset-selector-btn"]')).not.toBeNull();

  });

  it.each([
    ['primary', 'modelSelector.primaryModel', 'acme-fast-native'],
    ['fast', 'modelSelector.fastModel', 'umbra-main-native'],
  ])('labels the %s model on the homepage without a fast toggle', async (selection, label, modelName) => {
    await renderSelector(CATALOG_MODELS, selection);
    await openSettingsMenu();
    const row = document.body.querySelector('[data-testid="chat-model-selector-settings-model"]')!;
    expect(row.getAttribute('aria-label')).toBe(`${label}: ${modelName}`);
    expect(row.textContent).toBe(`${label}${modelName}`);
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-fast-row"]')).toBeNull();
    expect(document.body.querySelector('input[type="checkbox"]')).toBeNull();
  });

  const contextInput = () => document.body.querySelector<HTMLInputElement>('[data-testid="chat-model-selector-context-input"]')!;
  const editContext = async (value: string) => {
    if (!contextInput()) await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-settings-context"]')!.click());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(contextInput(), value);
      contextInput().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const saveContext = async () => {
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-context-save"]')!.click());
  };

  it('edits the resolved model context inline and preserves other configuration fields', async () => {
    const openSettings = vi.spyOn(quickActions, 'openSettings').mockImplementation(() => undefined);
    try {
      const models = CATALOG_MODELS.map(model => ({ ...model, context_window: 300_000, api_key: 'preserved-key', future_option: { enabled: true } }));
      flowChatStoreMocks.sessions.set('session-a', { config: { modelName: 'primary' } });
      await renderSelector(models, 'primary', 'session-a');
      await openSettingsMenu();
      expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('300K');
      await editContext('512000');
      expect(document.activeElement).toBe(contextInput());
      await saveContext();
      expect(configManager.updateConfig).toHaveBeenCalledExactlyOnceWith('ai.models', expect.any(Function));
      expect(await vi.mocked(configManager.updateConfig).mock.results[0].value).toEqual([
        { ...models[0], context_window: 512_000 }, models[1], models[2],
      ]);
      expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('512K');
      expect(flowChatStoreMocks.store.updateSessionMaxContextTokens).toHaveBeenCalledExactlyOnceWith('session-a', 512_000);
      expect(openSettings).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]'));
      expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    } finally {
      openSettings.mockRestore();
    }
  });

  it('validates context limits and respects composition and cancellation before saving', async () => {
    await renderSelector(CATALOG_MODELS.map(model => ({ ...model, context_window: 300_000 })));
    await openSettingsMenu();
    for (const invalid of ['', '31000', '2000001', '64000.5', 'tokens']) {
      await editContext(invalid);
      await saveContext();
      expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('modelSelector.home.contextInvalid');
      expect(configManager.updateConfig).not.toHaveBeenCalled();
    }
    await editContext('512000');
    await act(async () => contextInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })));
    expect(configManager.updateConfig).not.toHaveBeenCalled();
    await act(async () => contextInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(contextInput()).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('300K');
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    await editContext('512000');
    await act(async () => contextInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('512K');
  });

  it('retains the context draft and committed limit after failure, then allows retry', async () => {
    flowChatStoreMocks.sessions.set('session-a', { config: { modelName: 'primary' } });
    await renderSelector(CATALOG_MODELS.map(model => ({ ...model, context_window: 300_000 })), 'primary', 'session-a');
    await openSettingsMenu();
    await editContext('512000');
    vi.mocked(configManager.updateConfig).mockRejectedValueOnce(new Error('Host offline'));
    await saveContext();
    expect(contextInput().value).toBe('512000');
    expect(document.body.querySelector('[role="alert"]')?.textContent).toBe('modelSelector.home.contextSaveFailed');
    expect(flowChatStoreMocks.store.updateSessionMaxContextTokens).not.toHaveBeenCalled();
    await saveContext();
    expect(contextInput()).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('512K');
    expect(flowChatStoreMocks.store.updateSessionMaxContextTokens).toHaveBeenCalledExactlyOnceWith('session-a', 512_000);
  });

  it('does not apply an old context save to the newly activated device', async () => {
    flowChatStoreMocks.sessions.set('session-a', { config: { modelName: 'primary' } });
    await renderSelector(CATALOG_MODELS.map(model => ({ ...model, context_window: 300_000 })), 'primary', 'session-a');
    await openSettingsMenu();
    let finish!: (models: AIModelConfig[]) => void;
    vi.mocked(configManager.updateConfig).mockImplementationOnce(async (_path, update) => {
      const current = (await configManager.getConfigs(['ai.models']))['ai.models'];
      const updated = update(current) as AIModelConfig[];
      return new Promise(resolve => { finish = resolve; }).then(() => updated);
    });
    await editContext('512000');
    await saveContext();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': CATALOG_MODELS.map(model => ({ ...model, context_window: 128_000 })),
      'ai.default_models': { primary: 'acme-fast' },
      'ai.agent_model_defaults': { mode: 'primary' },
    });
    await act(async () => { activateSurface('peer-context-host'); });
    await act(async () => finish([]));
    expect(flowChatStoreMocks.store.updateSessionMaxContextTokens).not.toHaveBeenCalled();
    await openSettingsMenu();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-context"]')?.textContent).toContain('128K');
    expect(document.body.querySelector('[role="alert"]')).toBeNull();
  });








  it('keeps the original summary compact and confines routing to smart mode items', async () => {
    await renderSelector(CATALOG_MODELS, 'umbra-main', 'session-a');
    await openSettingsMenu();
    const home = () => document.body.querySelector('[data-testid="chat-model-selector-settings"]')!;
    expect(home().querySelector('[data-testid="chat-model-selector-settings-context"]')).not.toBeNull();
    expect(home().querySelector('[data-testid="chat-model-selector-settings-model"]')).not.toBeNull();
    expect(home().querySelector('[data-testid="model-selection-smart-preview"]')).toBeNull();
    expect(home().querySelector('[data-testid="model-billing-summary"]')).toBeNull();
    expect(home().querySelector('[data-testid="chat-model-selector-mode-choices"]')).toBeNull();
    Object.assign(routingHost, { ready: true, mode: 'smart' });
    await openSettingsMenu(); await openSettingsMenu();
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(home().querySelector('[data-testid="model-selection-smart-primary"]')).not.toBeNull();
    }, { timeout: 5000 });
    expect(home().querySelector('[data-testid="chat-model-selector-settings-context"]')).toBeNull();
    expect(home().querySelector('[data-testid="model-selection-smart-primary"]')).not.toBeNull();
    expect(home().querySelector('[data-testid="model-selection-smart-economy"]')).not.toBeNull();
    expect(home().querySelector('[data-testid="model-selection-subagent-field"]')).toBeNull();
    expect(home().querySelector('[data-testid="model-selection-scope"]')).toBeNull();
    expect(home().querySelector('[data-testid="model-routing-settings"]')).not.toBeNull();
    expect(home().querySelector('[data-testid="model-billing-toggle"]')).toBeNull();
    expect(home().querySelector('[data-testid="model-selection-advanced"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.textContent).toContain('modelSelector.modes.smart');
    expect(configManager.setConfig).not.toHaveBeenCalled();
    expect(agentAPI.updateSessionModel).not.toHaveBeenCalled();
  });











  it('keeps active smart contents when the host rejects switching it off', async () => {
    Object.assign(routingHost, { ready: true, mode: 'smart', defaultMode: 'smart' });
    flowChatStoreMocks.sessions.set('session-a', { config: { modelName: 'primary' } });
    await renderSelector(CATALOG_MODELS, 'primary', 'session-a'); await openSettingsMenu();
    vi.mocked(agentAPI.updateSessionModel).mockRejectedValueOnce(new Error('Session busy'));
    await toggleSmart();
    expect(smartToggle().checked).toBe(true);
    expect(document.body.querySelector('[data-testid="model-selection-smart-preview"]')).not.toBeNull();
    expect(routingHost.mode).toBe('smart');
    expect(configManager.setConfig).not.toHaveBeenCalled();
  });




  const roleOption = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-testid="model-selection-role-option"][data-model-id="${id}"]`)!;
  const openRole = async (role: 'primary' | 'economy') => {
    await act(async () => document.body.querySelector<HTMLButtonElement>(`[data-testid="model-selection-smart-${role}"]`)!.click());
  };

  it('configures smart role items independently and restores focus within the compact menu', async () => {
    Object.assign(routingHost, { ready: true, mode: 'smart', defaultMode: 'smart' });
    flowChatStoreMocks.sessions.set('session-a', { config: { modelName: 'umbra-main' } });
    await renderSelector(CATALOG_MODELS, 'umbra-main', 'session-a', { primary: 'acme-fast', fast: 'umbra-main', economy: 'umbra-main' });
    await openSettingsMenu(); await openRole('economy');
    await act(async () => roleOption('acme-deep').click());
    const economy = document.body.querySelector('[data-testid="model-selection-smart-economy"]');
    expect(economy?.textContent).toContain('acme-deep-native');
    expect(document.activeElement).toBe(economy);
    expect(configManager.updateConfig).toHaveBeenCalledExactlyOnceWith('ai.default_models', expect.any(Function));
    expect((await configManager.getConfigs(['ai.default_models']))['ai.default_models']).toEqual({ primary: 'acme-fast', fast: 'umbra-main', economy: 'acme-deep' });
    expect(configManager.setConfig).not.toHaveBeenCalled();
    expect(agentAPI.updateSessionModel).not.toHaveBeenCalled();
    expect(flowChatStoreMocks.sessions.get('session-a')?.config.modelName).toBe('umbra-main');
  });

  it('retains a failed role selection for retry without replacing its current binding', async () => {
    Object.assign(routingHost, { ready: true, mode: 'smart', defaultMode: 'smart' });
    await renderSelector(); await openSettingsMenu(); await openRole('primary');
    vi.mocked(configManager.updateConfig).mockRejectedValueOnce(new Error('Host unavailable'));
    await act(async () => roleOption('acme-deep').click());
    expect(roleOption('acme-fast').getAttribute('aria-checked')).toBe('true');
    expect(roleOption('acme-deep').disabled).toBe(false);
    await act(async () => roleOption('acme-deep').click());
    expect(document.body.querySelector('[data-testid="model-selection-smart-primary"]')?.textContent).toContain('acme-deep-native');
  });

  it('does not apply an old smart role save after activating a peer surface', async () => {
    Object.assign(routingHost, { ready: true, mode: 'smart', defaultMode: 'smart' });
    await renderSelector(); await openSettingsMenu(); await openRole('primary');
    let finish!: (value: DefaultModelsConfig) => void;
    vi.mocked(configManager.updateConfig).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => roleOption('acme-deep').click());
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': [model('peer', 'Peer', 'peer-provider', 'https://peer.test')],
      'ai.default_models': { primary: 'peer' }, 'ai.agent_model_defaults': { mode: 'primary' },
    });
    Object.assign(routingHost, { ready: false, mode: 'manual', defaultMode: 'manual' });
    await act(async () => activateSurface('peer-smart'));
    await act(async () => finish({ primary: 'acme-deep' }));
    expect(container.textContent).toContain('peer-native');
    expect(container.textContent).not.toContain('acme-deep-native');
  });

  it('opens Router setup from smart items without changing selection', async () => {
    Object.assign(routingHost, { ready: true, mode: 'smart', defaultMode: 'smart' });
    await renderSelector(); await openSettingsMenu();
    expect(document.body.querySelector('[data-testid="model-routing-enable"]')).toBeNull();
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="model-routing-settings"]')!.click());
    await vi.waitFor(async () => {
      await act(async () => { await Promise.resolve(); });
      expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('router.title');
    }, { timeout: 5000 });
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.body.querySelector('[data-testid="model-billing-toggle"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(configManager.setConfig).not.toHaveBeenCalled();
    expect(agentAPI.updateSessionModel).not.toHaveBeenCalled();
  });




  it('keeps routing and billing configuration out of the all-models defaults', async () => {
    await act(async () => root.render(<DefaultModelConfig models={CATALOG_MODELS} defaultModels={{ primary: 'acme-fast' }}
      loading={false} disabled={false} onDefaultModelsChange={vi.fn()} />));
    expect(container.querySelector('[data-openbitfun-part="primaryModel"]')).not.toBeNull();
    expect(Array.from(container.querySelectorAll('button')).some(button => button.textContent === 'routerConfigure')).toBe(false);
    expect(container.textContent).not.toContain('routerConfigure');
    expect(container.querySelector('[data-testid="model-billing-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="model-billing-toggle"]')).toBeNull();
    expect(agentAPI.getModelRoutingStatus).not.toHaveBeenCalled();
  });




  it('presents an existing enabled override as Auto without rewriting it', async () => {
    flowChatStoreMocks.sessions.set('session-a', {
      config: { agentType: 'Standard', modelName: 'umbra-main', reasoningPreset: 'on' },
    });
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'umbra-main',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: [
            { id: 'off', label: 'Off', order: 0, source: 'adapter_fallback', actions: [{ type: 'toggle', enabled: false }] },
            { id: 'on', label: 'On', order: 1, source: 'adapter_fallback', actions: [{ type: 'toggle', enabled: true }] },
            { id: 'low', label: 'Low', order: 10, source: 'adapter_fallback', actions: [{ type: 'effort', value: 'low' }] },
            { id: 'medium', label: 'Medium', order: 11, source: 'adapter_fallback', actions: [{ type: 'effort', value: 'medium' }] },
            { id: 'high', label: 'High', order: 12, source: 'adapter_fallback', actions: [{ type: 'effort', value: 'high' }] },
          ],
        },
      }],
    });

    await renderSelector(CATALOG_MODELS, 'primary', 'session-a');
    await openSettingsMenu();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>(
        '[data-testid="chat-model-selector-settings-reasoning"]',
      )?.click();
    });

    expect(document.body.querySelector(
      '[data-testid="chat-model-selector-settings"]',
    )).not.toBeNull();
    expect(optionsPanel()).toBeNull();
    const options = Array.from(document.body.querySelectorAll<HTMLButtonElement>(
      '[data-testid="chat-model-selector-reasoning-options"] button',
    ));
    expect(options.every(option => option.closest('[data-testid="chat-model-selector-settings"]'))).toBe(true);
    expect(options.map(option => option.dataset.openbitfunValue))
      .toEqual(['auto', 'preset:off', 'preset:low', 'preset:medium', 'preset:high']);
    expect(options.find(option => option.dataset.openbitfunValue === 'unavailable:xhigh')).toBeUndefined();
    expect(options.every(option => (
      option.querySelector('.openbitfun-model-selector__option-desc') === null
    ))).toBe(true);
    expect(options.every(option => option.querySelector('svg') === null)).toBe(true);
    expect(options.find(option => option.dataset.openbitfunValue === 'auto')?.getAttribute('aria-pressed'))
      .toBe('true');
    expect(flowChatStoreMocks.store.updateSessionReasoningPreset).not.toHaveBeenCalled();
    expect(agentAPI.updateSessionModel).not.toHaveBeenCalled();
  });

  it('binds a pre-session reasoning choice only to this composer, logical slot and deployment', async () => {
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'acme-fast',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: [
            { id: 'medium', label: 'Medium', order: 10, source: 'models_dev', actions: [{ type: 'effort', value: 'medium' }] },
            { id: 'high', label: 'High', order: 20, source: 'models_dev', actions: [{ type: 'effort', value: 'high' }] },
          ],
        },
      }],
    });

    await renderSelector();
    await openSettingsMenu();

    const reasoningRow = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-reasoning"]',
    );
    expect(reasoningRow?.textContent).toBe('modelSelector.home.effortreasoningSelector.auto');

    await act(async () => reasoningRow?.click());
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>(
        '[data-openbitfun-value="preset:high"]',
      )?.click();
    });

    const selected = observed.readInitialEffort!;
    expect(selected()).toEqual({ modelName: 'primary', reasoningModelId: 'acme-fast', reasoningPreset: 'high' });
    expect(getRecentReasoningPreset('acme-fast')).toBeUndefined();
    expect(flowChatStoreMocks.store.updateSessionReasoningPreset).not.toHaveBeenCalled();
    expect(container.querySelector(
      '[data-testid="chat-model-selector-trigger-reasoning"]',
    )?.textContent).toContain('reasoningSelector.levels.high');
    await act(async () => { root.render(null); });
    expect(selected).toThrow(/no longer current/);
    await renderSelector();
    expect(observed.readInitialEffort).toBeUndefined();
  });

  it('marks an explicit BTW model choice without changing future main-session defaults', async () => {
    flowChatStoreMocks.sessions.set('side', { sessionId: 'side', sessionKind: 'btw',
      agentBackedTransient: true, isTransient: true, dialogTurns: [], config: { modelName: 'acme-fast' } });
    await renderSelector(CATALOG_MODELS, 'primary', 'side');
    await openModelList();
    await act(async () => searchInput().focus());
    await searchFor('deep');
    await act(async () => modelOption('acme-deep')!.click());
    expect(flowChatStoreMocks.store.markBtwModelSelectionExplicit).toHaveBeenCalledWith('side');
    expect(flowChatStoreMocks.sessions.get('side')?.config.modelName).toBe('acme-deep');
    expect(configManager.setConfig).not.toHaveBeenCalled();
    expect(configManager.updateConfig).not.toHaveBeenCalled();
    expect(agentAPI.updateSessionModel).not.toHaveBeenCalled();
  });





  it('selects the advertised levels inline and keeps Auto separate from Off without closing the card', async () => {
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'acme-fast',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: ['off', 'low', 'medium', 'high', 'xhigh'].map((id, order) => ({
            id, label: id, order, source: 'models_dev', actions: id === 'off'
              ? [{ type: 'toggle', enabled: false }] : [{ type: 'effort', value: id }],
          })),
        },
      }],
    });
    await renderSelector();
    await openSettingsMenu();
    const slider = () => document.body.querySelector<HTMLInputElement>('input[type="range"]');
    const openReasoning = async () => {
      await act(async () => document.body.querySelector<HTMLButtonElement>(
        '[data-testid="chat-model-selector-settings-reasoning"]',
      )!.click());
    };
    expect(slider()).toBeNull();
    expect(document.body.querySelector('[data-reasoning-mode="auto"] [data-testid="chat-model-selector-settings-reasoning"]')?.textContent)
      .toBe('modelSelector.home.effortreasoningSelector.auto');

    await openReasoning();
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-reasoning-options"] [aria-pressed="true"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-openbitfun-value="auto"]')?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => document.body.querySelector<HTMLButtonElement>(
      '[data-openbitfun-value="preset:high"]',
    )!.click());
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(slider()).toBeNull();
    expect(optionsPanel()).toBeNull();
    const manualRow = document.body.querySelector('[data-reasoning-mode="manual"]')!;
    expect(manualRow.querySelector('[data-testid="chat-model-selector-settings-reasoning"]')?.textContent)
      .toBe('modelSelector.home.effortreasoningSelector.levels.high');
    expect(manualRow.querySelectorAll('[data-testid="chat-model-selector-settings-reasoning"]')).toHaveLength(1);
    expect(document.body.querySelector('[data-reasoning-mode="manual"] [data-openbitfun-name="reasoning-auto"]')).toBeNull();
    await openReasoning();
    expect(observed.readInitialEffort?.().reasoningPreset).toBe('high');
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-openbitfun-value="preset:off"]')!.click();
    });
    expect(observed.readInitialEffort?.().reasoningPreset).toBe('off');
    expect(slider()).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings-reasoning"]')?.textContent)
      .toBe('modelSelector.home.effortreasoningSelector.levels.off');
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-reasoning"]'));

    await openReasoning();
    await act(async () => document.body.querySelector<HTMLButtonElement>(
      '[data-openbitfun-value="auto"]',
    )!.click());
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(slider()).toBeNull();
    expect(getRecentReasoningPreset('acme-fast')).toBeUndefined();
    const autoRow = document.body.querySelector('[data-reasoning-mode="auto"]')!;
    const autoChoice = autoRow.querySelector('[data-testid="chat-model-selector-settings-reasoning"]');
    expect(autoChoice?.textContent).toBe('modelSelector.home.effortreasoningSelector.auto');
    expect(document.activeElement).toBe(autoChoice);
  });




  it('does not publish an unacknowledged model or context limit when the session update fails', async () => {
    flowChatStoreMocks.sessions.set('session-a', { config: {} });
    vi.mocked(agentAPI.updateSessionModel).mockRejectedValueOnce(new Error('session write failed'));
    await renderSelector(CATALOG_MODELS, 'umbra-main', 'session-a');
    await openMenu();
    await openProvider('provider-acme');
    await act(async () => modelOption('acme-deep')!.click());
    expect(flowChatStoreMocks.store.updateSessionModelName).not.toHaveBeenCalled();
    expect(flowChatStoreMocks.store.updateSessionMaxContextTokens).not.toHaveBeenCalled();
    expect(configManager.setConfig).not.toHaveBeenCalled();
  });

  it('shows only the chosen provider\'s models and applies a selection', async () => {
    await renderSelector(CATALOG_MODELS, 'umbra-main');
    await openMenu();
    await openProvider('provider-acme');

    expect(document.body.querySelector('[data-testid="chat-model-selector-back"]')).toBeNull();
    expect(providerRows()).toHaveLength(0);
    expect(modelOption('acme-fast')).not.toBeNull();
    expect(modelOption('acme-deep')).not.toBeNull();
    expect(modelOption('umbra-main')?.getAttribute('aria-checked')).toBe('true');
    expect(modelOption('acme-fast')?.querySelector('[data-openbitfun-part="label"]')?.textContent).toBe('acme-fast-native');
    expect(document.body.querySelector('[data-testid="chat-model-selector-results"]')?.contains(modelOption('acme-fast'))).toBe(true);
    // Model choices are concrete models owned by this provider.
    expect(modelOption('primary')).toBeNull();

    const card = document.body.querySelector('[data-testid="chat-model-selector-menu"]');
    let finishSave!: () => void;
    vi.mocked(configManager.setConfig).mockReturnValueOnce(new Promise<void>(resolve => { finishSave = resolve; }));
    await act(async () => {
      modelOption('acme-deep')?.click();
      await Promise.resolve();
    });
    expect(card?.getAttribute('data-open')).toBe('true');
    expect(optionsPanel()).not.toBeNull();
    await act(async () => { finishSave(); });

    expect(configManager.setConfig).toHaveBeenCalledWith(
      'ai.agent_model_selections.mode', { kind: 'model', model_ref: 'acme-deep' },
    );
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.querySelector('[data-testid="chat-model-selector-menu"]')).toBe(card);
    expect(optionsPanel()).toBeNull();
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]'));
    await act(async () => document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-model"]',
    )!.click());
    expect(modelOption('acme-deep')?.getAttribute('aria-checked')).toBe('true');
    expect(modelOption('umbra-main')?.getAttribute('aria-checked')).toBe('false');
  });

  it.each(['local', 'peer-empty-models'])('offers only model configuration without fallback context on %s when no model is configured', async surface => {
    activateSurface(surface);
    const onAvailabilityChange = vi.fn();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': [],
      'ai.default_models': {},
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'primary' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          currentTokens={1_000}
          maxTokens={128_128}
          onAvailabilityChange={onAvailabilityChange}
        />,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-btn"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('modelSelector.noModelSelected');
    expect(trigger?.dataset.tooltip).toBe('modelSelector.configure');
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'unconfigured',
      canSend: false,
    });

    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    await act(async () => {
      trigger!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      vi.advanceTimersToNextFrame();
    });
    await act(async () => { vi.advanceTimersToNextFrame(); });
    const menu = document.body.querySelector('[data-testid="chat-model-selector-menu"]')!;
    const configure = menu.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-open-settings"]')!;
    expect(menu.getAttribute('data-mode-empty')).toBe('true');
    expect(configure.closest('.openbitfun-model-selector__mode-empty')).not.toBeNull();
    expect(menu.querySelectorAll('button')).toHaveLength(1);
    expect(menu.textContent).toBe('modelSelector.configure');
    expect(document.activeElement).toBe(configure);
    expect(menu.querySelector('[data-testid="chat-model-selector-settings-context"]')).toBeNull();
    expect(menu.querySelector('[data-testid="chat-model-selector-status"]')).toBeNull();

    const openSettings = vi.spyOn(quickActions, 'openSettings').mockImplementation(() => undefined);
    try {
      await act(async () => configure.click());
      expect(openSettings).toHaveBeenCalledExactlyOnceWith({ pageId: 'ai.models' });
      expect(trigger?.getAttribute('aria-expanded')).toBe('false');
    } finally {
      openSettings.mockRestore();
    }
  });

  it('blocks sending with a missing pinned ID while keeping replacement models selectable', async () => {
    const onAvailabilityChange = vi.fn();
    flowChatStoreMocks.sessions.set('missing-model-session', {
      config: { agentType: 'Standard', modelName: 'removed-id' },
    });
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': CATALOG_MODELS,
      'ai.default_models': { primary: 'acme-fast' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'primary' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    await act(async () => {
      root.render(<ModelSelector currentMode="Standard" sessionId="missing-model-session"
        onAvailabilityChange={onAvailabilityChange} />);
      await Promise.resolve();
    });
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'target-model-unavailable', canSend: false,
    });
    await openMenu();
    await openProvider('provider-acme');
    expect(modelOption('acme-fast')).not.toBeNull();
  });

  it('distinguishes configured models from enabled chat models', async () => {
    const onAvailabilityChange = vi.fn();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': [{
        ...model('disabled-model', 'Disabled', 'provider-disabled', 'https://disabled.test/v1'),
        enabled: false,
      }],
      'ai.default_models': { primary: 'disabled-model' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'primary' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          onAvailabilityChange={onAvailabilityChange}
        />,
      );
      await Promise.resolve();
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-btn"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('modelSelector.status.noEnabledChatModel');
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'no-enabled-chat-model',
      canSend: false,
    });
  });

  it('reports the narrowest image ceiling across a primary selection and its fallback', async () => {
    const onAvailabilityChange = vi.fn();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': [{
        ...model('limited-vision', 'Limited', 'provider-local', 'https://local.test/v1'),
        capabilities: ['text_chat', 'image_understanding'],
        max_images_per_request: 5,
        channel_routing: { version: 1, fallback_model_ids: ['backup-vision'] },
      }, {
        ...model('backup-vision', 'Backup', 'provider-backup', 'https://backup.test/v1'),
        capabilities: ['text_chat', 'image_understanding'],
        max_images_per_request: 3,
      }],
      'ai.default_models': { primary: 'limited-vision' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'primary' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    await act(async () => {
      root.render(<ModelSelector currentMode="Standard" onAvailabilityChange={onAvailabilityChange} />);
      await Promise.resolve();
    });
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'ready',
      canSend: true,
      maxImagesPerRequest: 3,
    });
  });

  it('treats empty capabilities as the category default for legacy chat models', async () => {
    const onAvailabilityChange = vi.fn();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': [{
      ...model('legacy-chat', 'Legacy', 'provider-legacy', 'https://legacy.test/v1'),
      category: 'general_chat',
      capabilities: [],
      }],
      'ai.default_models': { primary: 'legacy-chat' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'legacy-chat' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });

    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          onAvailabilityChange={onAvailabilityChange}
        />,
      );
      await Promise.resolve();
    });
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'ready',
      canSend: true,
    });

    await openMenu();
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(1);
    await openProvider('provider-legacy');
    expect(modelOption('legacy-chat')).not.toBeNull();
  });

  it('keeps model choices available when the optional catalog request fails', async () => {
    const onAvailabilityChange = vi.fn();
    vi.mocked(configManager.getConfigs).mockResolvedValue({
      'ai.models': CATALOG_MODELS,
      'ai.default_models': { primary: 'acme-fast', fast: 'umbra-main' },
      'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'acme-fast' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
    });
    aiApiMocks.getModelCatalog.mockRejectedValueOnce(new Error('catalog unavailable'));

    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          modeDefaultModelId="acme-fast"
          onAvailabilityChange={onAvailabilityChange}
        />,
      );
      await Promise.resolve();
    });

    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'catalog-unavailable',
      canSend: true,
    });
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')).not.toBeNull();

    await openMenu();
    expect(document.body.querySelectorAll('[data-testid="chat-model-selector-option"]')).toHaveLength(3);
  });

  it('refreshes the selector after the model configuration is saved', async () => {
    const onAvailabilityChange = vi.fn();
    const firstModel = model('first-model', 'First', 'provider-first', 'https://first.test/v1');
    const secondModel = model('second-model', 'Second', 'provider-second', 'https://second.test/v1');

    vi.mocked(configManager.getConfigs)
      .mockResolvedValueOnce({
        'ai.models': [firstModel],
        'ai.default_models': { primary: 'first-model' },
        'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'first-model' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
      })
      .mockResolvedValueOnce({
        'ai.models': [secondModel],
        'ai.default_models': { primary: 'second-model' },
        'ai.agent_model_selections': { mode: { kind: 'model', model_ref: 'second-model' }, subagents: { default: { kind: 'model', model_ref: 'fast' }, builtin: {}, fork: { kind: 'inherit' } } },
      });

    await act(async () => {
      root.render(
        <ModelSelector
          currentMode='Standard'
          onAvailabilityChange={onAvailabilityChange}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.textContent)
      .toContain('first-model-native');

    const listeners = [...flowChatStoreMocks.configChangeListeners];
    expect(listeners).toHaveLength(3);
    await act(async () => {
      // ModelSettingsPage writes ai.models through ConfigManager's ai-scoped
      // mutation notification, so this is the post-save event to handle.
      listeners.forEach(listener => listener('ai'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('[data-testid="chat-model-selector-btn"]')?.textContent)
      .toContain('second-model-native');
    expect(onAvailabilityChange).toHaveBeenLastCalledWith({
      status: 'ready',
      canSend: true,
    });
  });

  it('keeps the current filtered list intact until the short exit finishes', async () => {
    await renderSelector();
    await openMenu();
    await openProvider('provider-acme');
    const surface = document.body.querySelector<HTMLElement>('[data-testid="chat-model-selector-menu"]')!;
    const closingOptions = optionsPanel();
    const selectedProviderModel = modelOption('acme-fast');
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-btn"]')!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await act(async () => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    expect(surface.getAttribute('data-open')).toBe('false');
    expect(surface.getAttribute('aria-hidden')).toBe('true');
    expect(surface.hasAttribute('inert')).toBe(true);
    expect(surface.getAttribute('data-menu-level')).toBe('models');
    expect(optionsPanel()).toBe(closingOptions);
    expect(modelOption('acme-fast')).toBe(selectedProviderModel);
    act(() => vi.advanceTimersByTime(99));
    expect(surface.isConnected).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(surface.isConnected).toBe(false);
  });

  it.each(['pointer', 'keyboard'])('cancels an exit and resets the summary when reopened by %s', async (input) => {
    await renderSelector();
    await openMenu();
    await openProvider('provider-acme');
    const surface = document.body.querySelector<HTMLElement>('[data-testid="chat-model-selector-menu"]')!;
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="chat-model-selector-btn"]')!;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    await act(async () => trigger.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })));
    act(() => vi.advanceTimersByTime(50));
    await act(async () => trigger.dispatchEvent(input === 'pointer'
      ? new MouseEvent('click', { bubbles: true, detail: 1 })
      : new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));

    expect(document.body.querySelector('[data-testid="chat-model-selector-menu"]')).toBe(surface);
    expect(surface.getAttribute('data-open')).toBe('true');
    expect(surface.getAttribute('data-menu-level')).toBe('settings');
    expect(surface.hasAttribute('inert')).toBe(false);
    expect(optionsPanel()).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings"]')).not.toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(surface.isConnected).toBe(true);
  });

  it('replaces summary contents on click and returns within the same menu surface', async () => {
    flowChatStoreMocks.sessions.set('session-a', {
      config: { agentType: 'Standard', modelName: 'umbra-main', reasoningPreset: 'high' },
    });
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'umbra-main',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: [
            { id: 'medium', label: 'Medium', order: 10, source: 'models_dev', actions: [{ type: 'effort', value: 'medium' }] },
            { id: 'high', label: 'High', order: 20, source: 'models_dev', actions: [{ type: 'effort', value: 'high' }] },
          ],
        },
      }],
    });

    await renderSelector(CATALOG_MODELS, 'primary', 'session-a');
    await openSettingsMenu();
    const modelRow = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-model"]',
    );
    const surface = document.body.querySelector('[data-testid="chat-model-selector-menu"]');
    await act(async () => {
      modelRow?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      modelRow?.focus();
    });
    expect(optionsPanel()).toBeNull();
    await act(async () => modelRow?.click());
    expect(optionsPanel()?.dataset.panelKind).toBe('models');
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings"]')).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-menu"]')).toBe(surface);
    expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(1);

    await act(async () => optionsPanel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    const reasoningRow = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-reasoning"]',
    )!;
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-model"]'));
    await act(async () => reasoningRow.click());
    expect(optionsPanel()).toBeNull();
    expect(document.body.querySelector('[data-testid="chat-model-selector-menu"]')).toBe(surface);
    expect(document.body.querySelector('[data-testid="chat-model-selector-settings"]')).not.toBeNull();
    await act(async () => document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    })));
    expect(optionsPanel()).toBeNull();
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="chat-model-selector-settings-reasoning"]'));
  });

  it('supports Right and Left Arrow navigation and dismisses the card on outside click', async () => {
    flowChatStoreMocks.sessions.set('session-a', {
      config: { agentType: 'Standard', modelName: 'umbra-main', reasoningPreset: 'high' },
    });
    aiApiMocks.getModelCatalog.mockResolvedValue({
      version: 1,
      default_models: { primary: 'acme-fast' },
      models: [{
        id: 'umbra-main',
        reasoning: {
          status: 'known',
          default_preset: 'medium',
          presets: [
            { id: 'medium', label: 'Medium', order: 10, source: 'models_dev', actions: [{ type: 'effort', value: 'medium' }] },
            { id: 'high', label: 'High', order: 20, source: 'models_dev', actions: [{ type: 'effort', value: 'high' }] },
          ],
        },
      }],
    });
    await renderSelector(CATALOG_MODELS, 'primary', 'session-a');
    await openSettingsMenu();
    const modelRow = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-model"]',
    );
    modelRow?.focus();

    await act(async () => {
      modelRow?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await new Promise(resolve => window.setTimeout(resolve, 25));
    });
    expect(optionsPanel()?.dataset.panelKind).toBe('models');
    expect(optionsPanel()?.contains(document.activeElement)).toBe(true);

    await act(async () => {
      optionsPanel()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(optionsPanel()).toBeNull();
    const returnedModelRow = document.body.querySelector<HTMLButtonElement>(
      '[data-testid="chat-model-selector-settings-model"]',
    )!;
    expect(document.activeElement).toBe(returnedModelRow);

    await act(async () => returnedModelRow.click());
    const closingOptions = optionsPanel();
    expect(closingOptions).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(optionsPanel()).toBe(closingOptions);
    expect(document.body.querySelector(
      '[data-testid="chat-model-selector-menu"]',
    )?.getAttribute('data-open')).toBe('false');
  });

  it('keeps a config written before the provider-instance migration visible', async () => {
    // Upgraded installs can still hold models without the grouping metadata;
    // they must stay selectable as their own provider rather than disappear.
    await renderSelector([
      ...CATALOG_MODELS,
      model('legacy-model', 'Legacy endpoint', undefined, 'https://legacy.test/v1'),
    ]);
    await openMenu();

    await openProvider('legacy-model');
    expect(modelOption('legacy-model')).not.toBeNull();
  });

  it('expands the secondary model picker rightward', async () => {
    await renderSelector();
    await openMenu();

    const menu = document.body.querySelector<HTMLElement>('[data-testid="chat-model-selector-menu"]');
    expect(menu?.getAttribute('data-expand-side')).toBe('right');
    const picker = optionsPanel();
    expect(picker?.getAttribute('data-expand-side')).toBe('right');
  });
});
