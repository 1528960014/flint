// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AIModelConfig } from '@/infrastructure/config/types';

const mocks = vi.hoisted(() => ({
  getOptionalConfig: vi.fn(),
  onCreate: vi.fn(),
  onClose: vi.fn(),
  native: false,
  getClientModels: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', async () => {
  const { createTestI18nT } = await import('@/test/i18nTestUtils');
  return { useI18n: () => ({ t: createTestI18nT('common') }) };
});

vi.mock(import('@/infrastructure/runtime'), async original => ({
  ...await original(),
  isDesktopRuntime: () => mocks.native,
}));

vi.mock('@/infrastructure/api/service-api/ACPClientAPI', () => ({
  ACPClientAPI: {
    getClients: async () => [],
    probeClientRequirements: async () => [],
    getClientModels: mocks.getClientModels,
  },
}));

vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { getOptionalConfig: mocks.getOptionalConfig },
}));

vi.mock('@openbitfun/ui', async importOriginal => {
  const ui = await importOriginal<typeof import('@openbitfun/ui')>();
  const Wrapper = ({ children }: React.PropsWithChildren) => <div>{children}</div>;
  const DialogWrapper = ({ children, onKeyDown }: React.PropsWithChildren<Pick<React.HTMLAttributes<HTMLDivElement>, 'onKeyDown'>>) => (
    <div onKeyDown={onKeyDown}>{children}</div>
  );
  return {
    ...ui,
    Dialog: DialogWrapper,
    DialogBody: Wrapper,
    DialogClose: () => null,
    DialogDescription: Wrapper,
    DialogFooter: Wrapper,
    DialogHeader: Wrapper,
    DialogHeading: Wrapper,
    DialogTitle: ({ children }: React.PropsWithChildren) => <h2>{children}</h2>,
  };
});

import { CreateAssistantModal } from './CreateAssistantModal';

function model(overrides: Partial<AIModelConfig>): AIModelConfig {
  return {
    id: 'model-1',
    name: 'OpenAI - gpt-4o',
    provider: 'openai',
    base_url: 'https://api.openai.com/v1',
    model_name: 'gpt-4o',
    enabled: true,
    category: 'multimodal',
    capabilities: ['text_chat', 'function_calling'],
    ...overrides,
  };
}

describe('CreateAssistantModal model picker', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.native = false;
    mocks.getClientModels.mockReset();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.getOptionalConfig.mockReset().mockResolvedValue([
      model({}),
      model({ id: 'model-2', name: 'Anthropic - claude-sonnet', provider: 'anthropic',
        base_url: 'https://api.anthropic.com/v1', model_name: 'claude-sonnet' }),
    ]);
    mocks.onCreate.mockReset().mockResolvedValue(undefined);
    mocks.onClose.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelector('[data-openbitfun-overlay-host="true"]')?.remove();
  });

  const render = async () => {
    await act(async () => {
      root.render(<CreateAssistantModal open onClose={mocks.onClose} onCreate={mocks.onCreate} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  const summary = () => container.querySelector<HTMLButtonElement>(
    '[data-testid="create-assistant-runtime-summary"]',
  )!;

  const openPicker = () => act(async () => {
    if (summary().getAttribute('aria-expanded') !== 'true') summary().click();
    await Promise.resolve();
  });

  const choose = async (label: string) => {
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find(node => node.textContent?.includes(label));
    expect(option).toBeDefined();
    await act(async () => {
      option!.click();
    });
  };

  const typeCustom = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
  };

  const submit = async () => {
    await act(async () => {
      container.querySelector<HTMLFormElement>('[data-openbitfun-part="root"]')!.requestSubmit();
      await Promise.resolve();
    });
  };

  it('selects a configured model and clears back to the session default', async () => {
    await render();
    expect(mocks.getOptionalConfig).toHaveBeenCalledWith('ai.models');
    expect(summary().textContent).toContain('Default: follow session');

    await openPicker();
    expect(document.body.textContent).toContain('OpenAI');
    expect(document.body.textContent).toContain('Anthropic');
    await choose('gpt-4o');
    expect(summary().textContent).toContain('gpt-4o');

    await submit();
    expect(mocks.onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      harnessType: 'builtin',
      harnessModelId: 'gpt-4o',
    }));

    await openPicker();
    await choose('Default: follow session');
    expect(summary().textContent).toContain('Default: follow session');

    await submit();
    expect(mocks.onCreate).toHaveBeenLastCalledWith(expect.not.objectContaining({
      harnessModelId: expect.anything(),
    }));
  });

  it('accepts a custom model id for an ACP harness and clears the old catalog pick', async () => {
    await render();
    await openPicker();
    await choose('gpt-4o');
    expect(summary().textContent).toContain('gpt-4o');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="create-assistant-harness-codex"]')!.click();
    });
    expect(summary().textContent).toContain('Default: follow session');
    expect(container.querySelector('[data-testid="create-assistant-model-hint"]')?.textContent)
      .toContain('Models are provided by the ACP client');

    await openPicker();
    await typeCustom('111/gpt-6.2-sol');
    expect(summary().textContent).toContain('111/gpt-6.2-sol');

    await submit();
    expect(mocks.onCreate).toHaveBeenLastCalledWith(expect.objectContaining({
      harnessType: 'codex',
      harnessModelId: '111/gpt-6.2-sol',
    }));
  });

  it('submits the provider-qualified selector from the OMP catalog', async () => {
    mocks.native = true;
    mocks.getClientModels.mockResolvedValue([
      { id: '111/gpt-6.2-sol', name: 'GPT Sol', providerName: '111' },
      { id: 'provider-a/glm-5.3-flash', name: 'GLM Flash', providerName: 'provider-a' },
    ]);
    await render();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="create-assistant-harness-omp"]')!.click();
    });
    await openPicker();
    expect(document.body.textContent).toContain('provider-a');
    await choose('GPT Sol');
    await submit();
    expect(mocks.onCreate).toHaveBeenCalledWith(expect.objectContaining({
      harnessType: 'omp',
      harnessModelId: '111/gpt-6.2-sol',
    }));
  });

  it('expands runtime controls inline and keeps Ctrl+Enter IME-safe', async () => {
    await render();
    const accordion = container.querySelector('[data-testid="create-assistant-runtime-accordion"]')!;
    expect(accordion.getAttribute('data-open')).toBe('false');
    expect(summary().getAttribute('aria-expanded')).toBe('false');

    await openPicker();
    expect(accordion.getAttribute('data-open')).toBe('true');
    expect(accordion.querySelector('[data-openbitfun-part="engineGrid"]')).toBeTruthy();
    expect(accordion.querySelectorAll('.flint-create-assistant-modal__harness-card')).toHaveLength(9);
    expect(accordion.querySelector('[data-openbitfun-part="modelList"]')).toBeTruthy();

    const nameInput = container.querySelector<HTMLInputElement>('[data-testid="create-assistant-name-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameInput, 'Researcher');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
      nameInput.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Enter', ctrlKey: true, bubbles: true, isComposing: true,
      }));
    });
    expect(mocks.onCreate).not.toHaveBeenCalled();

    await act(async () => {
      nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      await Promise.resolve();
    });
    expect(mocks.onCreate).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Researcher',
      identityDocument: expect.stringContaining('avatar: flint-char:v1:'),
    }));
  });

  it('keeps the field usable and explains the empty catalog', async () => {
    mocks.getOptionalConfig.mockResolvedValueOnce([]);
    await render();
    await openPicker();

    expect(container.querySelector('[data-testid="create-assistant-model-hint"]')?.textContent)
      .toContain('No configured models yet');
    await openPicker();
    await typeCustom('provider-a/glm-5.3-flash');
    await submit();
    expect(mocks.onCreate).toHaveBeenCalledWith(expect.objectContaining({
      harnessModelId: 'provider-a/glm-5.3-flash',
    }));
  });
});
