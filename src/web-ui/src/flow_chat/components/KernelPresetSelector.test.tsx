// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_KERNEL_PRESETS,
  flintKernelAPI,
  type HarnessPresetInfo,
} from '@/infrastructure/api/service-api/FlintKernelAPI';
import { KernelPresetSelector } from './KernelPresetSelector';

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

  it('lists all 6 built-in presets plus workspace custom presets and hot-swaps mid-session', async () => {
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
    expect(options).toHaveLength(7);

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
});
