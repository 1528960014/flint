// @vitest-environment jsdom
import React, { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from '../../settingsStore';
import OrchestrationPage from './OrchestrationPage';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  getOptionalConfig: vi.fn(),
  setConfig: vi.fn(),
  updateChiefConfig: vi.fn(),
  runPatrol: vi.fn(),
  refresh: vi.fn(),
  openScene: vi.fn(),
  notify: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  overview: null as null | {
    chiefConfig: Partial<{
      engine: string;
      modelId: string;
      proactiveEnabled: boolean;
      maxConcurrentWriteWorkers: number;
      maxRetryRounds: number;
      patrolCooldownSecs: number;
    }>;
  },
  error: null as string | null,
}));

vi.mock('@/core/super-agent', () => ({
  ENGINE_OPTIONS: ['native', 'claude'],
  localizeEngineLabel: (opt: string) => opt,
  useSuperAgentStore: (selector: (s: Record<string, unknown>) => unknown) => selector({
    overview: mocks.overview,
    error: mocks.error,
    ensureSubscribed: () => () => undefined,
    updateChiefConfig: mocks.updateChiefConfig,
    runPatrol: mocks.runPatrol,
    refresh: mocks.refresh,
  }),
}));
vi.mock('@/app/stores/sceneStore', () => ({
  useSceneStore: { getState: () => ({ openScene: mocks.openScene }) },
}));
vi.mock('@/infrastructure/config/hooks/useConfigSeed', () => ({
  useConfigSeed: () => ({ loaded: false, get: (_k: string, d: unknown) => d }),
}));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: {
    getOptionalConfig: mocks.getOptionalConfig,
    setConfig: mocks.setConfig,
  },
}));
vi.mock('@/infrastructure/peer-device/deviceSurface', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/infrastructure/peer-device/deviceSurface')>();
  const scope = { epoch: 1, surfaceId: 'local', isCurrent: () => true, assertCurrent: () => undefined, key: (...p: string[]) => p.join(':') };
  return { ...actual, getActiveSurfaceScope: () => scope };
});
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks.notify }));
vi.mock('../../pages/ai/SubagentModelOverrideSection', () => ({
  default: () => <div data-testid="subagent-override-section" />,
}));
vi.mock('../../pages/ai/ReviewCapacitySection', () => ({
  default: () => <div data-testid="review-capacity-section" />,
}));
vi.mock('../../pages/ai/ToolJsonRepairSection', () => ({
  default: () => <div data-testid="tool-json-repair-section" />,
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigLoadingState: () => <div data-testid="loading" />,
  ConfigRetryState: ({ message, onRetry }: { message: string; onRetry: () => void }) => (
    <button type="button" data-testid="retry" onClick={onRetry}>{message}</button>
  ),
}));
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en-US' } }) };
});
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Button: ({ children, disabled, onClick }: React.ComponentProps<'button'>) => (
      <button type="button" disabled={disabled} onClick={onClick}>{children}</button>
    ),
    Input: ({ size: _s, ...props }: React.ComponentProps<'input'>) => <input {...props} />,
    Switch: ({ checked, disabled, onChange, 'aria-label': label }: React.ComponentProps<'input'>) => (
      <input type="checkbox" role="switch" aria-label={label} checked={Boolean(checked)} disabled={disabled} onChange={onChange} />
    ),
    Select: ({ value, options, onValueChange, 'aria-label': label }: {
      value: string; options: { value: string; label: string }[]; onValueChange: (v: string) => void; 'aria-label': string;
    }) => (
      <div data-select={label} data-value={value}>
        {options.map(opt => (
          <button key={opt.value} type="button" data-option={opt.value} onClick={() => onValueChange(opt.value)}>
            {opt.label}
          </button>
        ))}
      </div>
    ),
    Tooltip: wrap,
  };
});

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => { await Promise.resolve(); });
  }
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('OrchestrationPage v2', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({ activePageId: 'ai.execution', location: undefined });
    mocks.overview = {
      chiefConfig: {
        engine: 'native',
        modelId: '',
        proactiveEnabled: true,
        maxConcurrentWriteWorkers: 4,
        maxRetryRounds: 2,
        patrolCooldownSecs: 60,
      },
    };
    mocks.error = null;
    mocks.updateChiefConfig.mockResolvedValue(undefined);
    mocks.setConfig.mockResolvedValue(undefined);
    mocks.getOptionalConfig.mockImplementation(async (path: string) => {
      if (path === 'ai.max_rounds') return 128;
      if (path === 'ai.subagent_max_concurrency') return 50;
      if (path === 'ai.models') return [];
      return null;
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('commits Chief fields as delta-only patches without a manual Save button', async () => {
    await act(async () => { root.render(<OrchestrationPage />); });
    await flush();

    const saveButtons = Array.from(host.querySelectorAll('button')).filter(b => /save|保存/i.test(b.textContent ?? ''));
    expect(saveButtons).toHaveLength(0);

    const toggle = host.querySelector<HTMLInputElement>('input[aria-label="Proactive patrol"]')!;
    await act(async () => { toggle.click(); });
    await flush();
    expect(mocks.updateChiefConfig).toHaveBeenCalledWith({ proactiveEnabled: false });
  });

  it('locks incomplete Chief snapshot with a retry control', async () => {
    mocks.overview = { chiefConfig: { engine: 'native', proactiveEnabled: true } };
    await act(async () => { root.render(<OrchestrationPage />); });
    await flush();

    const retry = host.querySelector<HTMLButtonElement>('[data-testid="retry"]')!;
    expect(retry).toBeTruthy();
    expect(retry.textContent).toContain('incomplete');
    await act(async () => { retry.click(); });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('clamps stored subagent concurrency display without auto-writing and drills into subagent models', async () => {
    await act(async () => { root.render(<OrchestrationPage />); });
    await flush();

    const concurrency = host.querySelector<HTMLInputElement>('input[aria-label="Max concurrent subagents"]')!;
    expect(concurrency.value).toBe('16');
    expect(host.textContent).toContain('Stored value 50 exceeds cap');
    expect(mocks.setConfig).not.toHaveBeenCalled();

    const rounds = host.querySelector<HTMLInputElement>('input[aria-label="Max reasoning rounds"]')!;
    await act(async () => {
      rounds.focus();
      setInputValue(rounds, '200');
      rounds.blur();
    });
    await flush();
    expect(mocks.setConfig).toHaveBeenCalledWith('ai.max_rounds', 200);

    const drill = host.querySelector<HTMLButtonElement>('[data-setting-row="subagents.models"]')!;
    await act(async () => { drill.click(); });
    await flush();
    expect(useSettingsStore.getState().location?.subPage).toBe('subagent-models');
    expect(host.querySelector('[data-testid="subagent-override-section"]')).toBeTruthy();
  });
});
