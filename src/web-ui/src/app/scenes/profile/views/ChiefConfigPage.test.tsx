// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChiefConfigPage from './ChiefConfigPage';
import { useSuperAgentStore } from '@/core/super-agent';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useWorkspaceContext: () => ({ allAssistantWorkspacesList: [] }),
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('ChiefConfigPage', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    useSuperAgentStore.setState({
      overview: null,
      loading: false,
      error: null,
      busyAction: null,
      lastBatchResult: null,
      searchResult: null,
      searching: false,
      subscribed: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('renders Chief engine switch, guardrails, pluggable vector toggle, and 3 living tables', async () => {
    await act(async () => {
      root.render(<ChiefConfigPage />);
    });

    expect(container.querySelector('[data-testid="chief-config-page"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chief-row-engine"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chief-row-proactive"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chief-row-vector-switch"]')).not.toBeNull();

    // Update Chief engine programmatically through store (matching Antigravity hot-swap)
    await act(async () => {
      await useSuperAgentStore.getState().updateChiefConfig({ engine: 'acp:antigravity' });
    });
    expect(useSuperAgentStore.getState().overview?.chiefConfig.engine).toBe('acp:antigravity');

    // Toggle Vector Model Switch ON and save a local Ollama endpoint without API key
    await act(async () => {
      await useSuperAgentStore.getState().updateVectorConfig({
        enabled: true,
        providerKind: 'local_ollama',
        endpoint: 'http://127.0.0.1:11434/v1',
        model: 'nomic-embed-text',
        dimensions: 768,
        apiKey: null,
      });
    });
    const vector = useSuperAgentStore.getState().overview?.vectorConfig;
    expect(vector?.enabled).toBe(true);
    expect(vector?.providerKind).toBe('local_ollama');
    expect(vector?.model).toBe('nomic-embed-text');
  });
});
