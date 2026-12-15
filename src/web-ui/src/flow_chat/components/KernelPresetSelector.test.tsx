// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_KERNEL_PRESETS,
  flintKernelAPI,
  type HarnessPresetInfo,
} from '@/infrastructure/api/service-api/FlintKernelAPI';
import {
  isLightweightModelForFreehand,
  KernelPresetSelector,
} from './KernelPresetSelector';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@openbitfun/ui', async (importOriginal) => {
  const ReactModule = await import('react');
  const actual = await importOriginal<typeof import('@openbitfun/ui')>();
  return {
    ...actual,
    Tooltip: ({ children }: { children: React.ReactNode }) => (
      <ReactModule.Fragment>{children}</ReactModule.Fragment>
    ),
  };
});

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('KernelPresetSelector', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.restoreAllMocks();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    vi.spyOn(flintKernelAPI, 'onModeSwitched').mockResolvedValue(() => {});
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
  });

  it('lists all built-in presets plus workspace custom presets and hot-swaps mid-session', async () => {
    const customList: HarnessPresetInfo[] = [
      ...BUILTIN_KERNEL_PRESETS,
      {
        id: 'rust-auditor',
        name: 'Rust Auditor',
        description: 'Custom read-only auditor preset.',
        readonly: true,
        editableTranscriptProjection: false,
      },
    ];
    const listSpy = vi.spyOn(flintKernelAPI, 'listPresets').mockResolvedValue(customList);
    const switchSpy = vi.spyOn(flintKernelAPI, 'switchPreset').mockResolvedValue({
      sessionId: 'sess-1',
      presetId: 'code',
      model: 'gpt-5',
      provider: 'openai_responses',
      activeLeafId: 'e_1',
      entryCount: 3,
    });
    const onPresetChange = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <KernelPresetSelector
          sessionId="sess-1"
          workspacePath="/repo"
          currentPresetId="standard"
          onPresetChange={onPresetChange}
        />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="chat-kernel-preset-selector-btn"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain('Standard');

    await act(async () => {
      trigger!.click();
    });
    await flushMicrotasks();

    expect(listSpy).toHaveBeenCalledWith('/repo');
    const options = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="chat-kernel-preset-option"]'),
    );
    expect(options).toHaveLength(BUILTIN_KERNEL_PRESETS.length + 1);
    for (const id of ['standard', 'plan', 'verify', 'debug', 'swarm', 'autopilot', 'review']) {
      expect(options.some((el) => el.getAttribute('data-preset-id') === id)).toBe(true);
    }
    const groupLabels = Array.from(
      document.querySelectorAll('[data-testid="chat-kernel-preset-group-label"]'),
    ).map((el) => el.textContent);
    expect(groupLabels).toEqual(['日常开发', '高阶编排', '只读与定制', '自定义模式']);

    const codeOption = options.find((el) => el.getAttribute('data-preset-id') === 'code');
    expect(codeOption).toBeDefined();

    await act(async () => {
      codeOption!.click();
    });
    await flushMicrotasks();

    expect(switchSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      presetId: 'code',
    });
    expect(onPresetChange).toHaveBeenCalledWith('code');
    expect(trigger?.textContent).toContain('Code (PTC)');
  });

  it('shows a gentle hint on Freehand only when paired with a lightweight model', async () => {
    expect(isLightweightModelForFreehand('gemini-3-flash')).toBe(true);
    expect(isLightweightModelForFreehand('gpt-5-mini')).toBe(true);
    expect(isLightweightModelForFreehand('claude-haiku-4-5')).toBe(true);
    expect(isLightweightModelForFreehand('claude-opus-4-6')).toBe(false);
    expect(isLightweightModelForFreehand('gpt-6.2-astra')).toBe(false);

    vi.spyOn(flintKernelAPI, 'listPresets').mockResolvedValue([...BUILTIN_KERNEL_PRESETS]);

    root = createRoot(container);
    act(() => {
      root!.render(
        <KernelPresetSelector
          sessionId="sess-2"
          workspacePath="/repo"
          currentPresetId="standard"
          currentModelName="gpt-5-mini"
        />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="chat-kernel-preset-selector-btn"]',
    );
    await act(async () => {
      trigger!.click();
    });
    await flushMicrotasks();

    const hint = document.querySelector('[data-testid="chat-kernel-preset-freehand-model-hint"]');
    expect(hint).not.toBeNull();
    expect(hint?.textContent).toContain('Standard');
  });
});
