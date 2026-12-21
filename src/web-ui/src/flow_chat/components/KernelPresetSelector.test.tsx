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
  resolveKernelPresetIdFromMode,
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

  it('exposes exactly the six core presets plus workspace custom presets and hot-swaps mid-session', async () => {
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
      presetId: 'autopilot',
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
    for (const id of ['standard', 'plan', 'research', 'review', 'autopilot', 'freehand']) {
      expect(options.some((el) => el.getAttribute('data-preset-id') === id)).toBe(true);
    }
    for (const retired of ['verify', 'debug', 'swarm', 'code', 'creator']) {
      expect(options.some((el) => el.getAttribute('data-preset-id') === retired)).toBe(false);
    }
    const groupLabels = Array.from(
      document.querySelectorAll('[data-testid="chat-kernel-preset-group-label"]'),
    ).map((el) => el.textContent);
    expect(groupLabels).toEqual(['核心执行', '只读专精', '自定义模式']);

    const autopilotOption = options.find((el) => el.getAttribute('data-preset-id') === 'autopilot');
    expect(autopilotOption).toBeDefined();

    await act(async () => {
      autopilotOption!.click();
    });
    await flushMicrotasks();

    expect(switchSpy).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      presetId: 'autopilot',
    });
    expect(onPresetChange).toHaveBeenCalledWith('autopilot');
    expect(trigger?.textContent).toContain('Autopilot');
  });

  it('synchronizes only matching kernel events without a second switch request', async () => {
    const listen = vi.spyOn(flintKernelAPI, 'onModeSwitched').mockResolvedValue(() => {});
    const publish = vi.fn();
    const select = vi.fn();
    root = createRoot(container);
    act(() => root!.render(<KernelPresetSelector sessionId="s" liveSwitch={false}
      onPresetChange={select} onPresetSynced={publish} />));
    const receive = listen.mock.calls[0][0];
    act(() => receive({ sessionId: 'other', fromPreset: 'standard', toPreset: 'plan' }));
    expect(publish).not.toHaveBeenCalled();
    act(() => receive({ sessionId: 's', fromPreset: 'standard', toPreset: 'plan' }));
    expect(publish).toHaveBeenCalledWith('plan');
    expect(select).not.toHaveBeenCalled();
  });

  it('locks the selector once the session has conversation turns', async () => {
    const listSpy = vi
      .spyOn(flintKernelAPI, 'listPresets')
      .mockResolvedValue([...BUILTIN_KERNEL_PRESETS]);
    const switchSpy = vi.spyOn(flintKernelAPI, 'switchPreset');
    const onPresetChange = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <KernelPresetSelector
          sessionId="sess-locked"
          workspacePath="/repo"
          currentPresetId="standard"
          locked
          onPresetChange={onPresetChange}
        />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="chat-kernel-preset-selector-btn"]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(true);
    expect(trigger?.getAttribute('data-locked')).toBe('true');
    expect(trigger?.getAttribute('title')).toBe('kernelPreset.lockedHint');

    await act(async () => {
      trigger!.click();
    });
    await flushMicrotasks();

    expect(document.querySelector('[data-testid="chat-kernel-preset-selector-menu"]')).toBeNull();
    expect(switchSpy).not.toHaveBeenCalled();
    expect(onPresetChange).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('allows hot-swapping on idle sessions with history and shows cache-reset hint', async () => {
    vi.spyOn(flintKernelAPI, 'listPresets').mockResolvedValue([...BUILTIN_KERNEL_PRESETS]);
    const switchSpy = vi.spyOn(flintKernelAPI, 'switchPreset').mockResolvedValue({
      sessionId: 'sess-hist',
      presetId: 'standard',
      model: 'gpt-5',
      provider: 'openai_responses',
      activeLeafId: 'e_2',
      entryCount: 5,
    });
    const onPresetChange = vi.fn();

    root = createRoot(container);
    act(() => {
      root!.render(
        <KernelPresetSelector
          sessionId="sess-hist"
          workspacePath="/repo"
          currentPresetId="plan"
          locked={false}
          hasHistory
          onPresetChange={onPresetChange}
        />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="chat-kernel-preset-selector-btn"]',
    )!;
    expect(trigger.disabled).toBe(false);
    await act(async () => {
      trigger.click();
    });
    await flushMicrotasks();

    const menu = document.querySelector('[data-testid="chat-kernel-preset-selector-menu"]');
    expect(menu?.textContent).toContain('kernelPreset.cacheResetHint');

    const standardOption = document.querySelector<HTMLButtonElement>(
      '[data-testid="chat-kernel-preset-option"][data-preset-id="standard"]',
    )!;
    await act(async () => {
      standardOption.click();
    });
    await flushMicrotasks();

    expect(switchSpy).toHaveBeenCalledWith({ sessionId: 'sess-hist', presetId: 'standard' });
    expect(onPresetChange).toHaveBeenCalledWith('standard');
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

  it('normalizes FlowChat session modes onto built-in kernel preset IDs consistently', () => {
    expect(resolveKernelPresetIdFromMode(undefined)).toBe('standard');
    expect(resolveKernelPresetIdFromMode('Standard')).toBe('standard');
    expect(resolveKernelPresetIdFromMode('Claw')).toBe('standard');
    expect(resolveKernelPresetIdFromMode('freehand')).toBe('freehand');
    expect(resolveKernelPresetIdFromMode('plan')).toBe('plan');
    expect(resolveKernelPresetIdFromMode('research')).toBe('research');
    expect(resolveKernelPresetIdFromMode('review')).toBe('review');
    expect(resolveKernelPresetIdFromMode('autopilot')).toBe('autopilot');
    // Retired modes map smoothly onto the absorbing core modes.
    expect(resolveKernelPresetIdFromMode('verify')).toBe('autopilot');
    expect(resolveKernelPresetIdFromMode('flint:verify')).toBe('autopilot');
    for (const retired of ['code', 'ptc', 'debug', 'swarm', 'orchestrate', 'orchestrator', 'creator']) {
      expect(resolveKernelPresetIdFromMode(retired)).toBe('standard');
      expect(resolveKernelPresetIdFromMode(`kernel:${retired}`)).toBe('standard');
    }
    expect(resolveKernelPresetIdFromMode('architect')).toBe('plan');
    expect(resolveKernelPresetIdFromMode('custom-preset')).toBe('custom-preset');
  });
});
