/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PersonalOverviewScene from './PersonalOverviewScene';
import type { HomeSelection, HomeTelemetrySnapshot, HomeTimeRange } from './home/homeTelemetryTypes';

const mocks = vi.hoisted(() => ({
  selectAppearance: vi.fn(),
  notifySuccess: vi.fn(),
  refresh: vi.fn(),
  selectedAppearanceId: 'flint-prism-obsidian',
  lastRange: '90d' as HomeTimeRange,
  lastSelection: null as HomeSelection,
}));

function createSnapshot(range: HomeTimeRange, selection: HomeSelection): HomeTelemetrySnapshot {
  const isAgentSelected = selection?.type === 'agent' && selection.id === 'hajimi';
  const isChannelSelected = selection?.type === 'channel' && selection.id === 'antigravity';
  return {
    range,
    loading: false,
    errorStatus: null,
    totalAll: 120_000_000,
    focusTotal: isAgentSelected ? 48_000_000 : isChannelSelected ? 72_000_000 : 120_000_000,
    focusMain: 96_000_000,
    focusSub: 24_000_000,
    focusLabel: isAgentSelected ? '哈基米' : isChannelSelected ? 'Antigravity' : null,
    focusAgent: isAgentSelected
      ? {
        id: 'hajimi',
        workspaceId: 'ws-hajimi',
        name: '哈基米',
        stableKey: 'ws-hajimi',
        accent: 'rgb(99, 148, 255)',
        motif: 'astral',
        status: 'online',
        engineLabel: 'Antigravity',
        tokens: 48_000_000,
        sessions: 28,
      }
      : null,
    focusChannel: isChannelSelected
      ? {
        id: 'antigravity',
        key: 'g-antigravity',
        name: 'Antigravity',
        protocol: 'Gemini 3 Pro · Claude Opus',
        series: 1,
        priced: true,
        tokens: 72_000_000,
        focusTokens: 72_000_000,
        requests: 420,
        costUSD: 42.5,
        cacheRate: 0.91,
        subModels: [
          { name: 'Gemini 3 Pro', tokens: 72_000_000, requests: 420, costUSD: 42.5, priced: true, share: 1 },
        ],
      }
      : null,
    sessions: 42,
    requests: 640,
    cacheRead: 108_000_000,
    cacheReportedInput: 114_000_000,
    cacheHitPct: 95,
    fresh: 12_000_000,
    input: 5_000_000,
    cacheWrite: 3_000_000,
    output: 4_000_000,
    pricedCostSum: 64.2,
    globalCostSum: 64.2,
    unpricedChannels: 1,
    currentStreak: 7,
    longestStreak: 19,
    peakHour: 21,
    hasHourlyData: true,
    heatDays: Array.from({ length: 364 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 11, 7) + i * 86_400_000).toISOString().slice(0, 10),
      total: i > 350 ? 3_000_000 : 0,
    })),
    monthLabels: ['12月', '2月', '4月', '6月', '8月', '10月', '12月'],
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      tokens: hour === 21 ? 20_000_000 : 2_000_000,
    })),
    agents: [
      {
        id: 'hajimi',
        workspaceId: 'ws-hajimi',
        name: '哈基米',
        stableKey: 'ws-hajimi',
        accent: 'rgb(99, 148, 255)',
        motif: 'astral',
        status: 'online',
        engineLabel: 'Antigravity',
        tokens: 48_000_000,
        sessions: 28,
      },
    ],
    channels: [
      {
        id: 'antigravity',
        key: 'g-antigravity',
        name: 'Antigravity',
        protocol: 'Gemini 3 Pro · Claude Opus',
        series: 1,
        priced: true,
        tokens: 72_000_000,
        focusTokens: 72_000_000,
        requests: 420,
        costUSD: 42.5,
        cacheRate: 0.91,
        subModels: [
          { name: 'Gemini 3 Pro', tokens: 72_000_000, requests: 420, costUSD: 42.5, priced: true, share: 1 },
        ],
      },
    ],
    edges: [
      {
        key: 'hajimi::antigravity',
        agentId: 'hajimi',
        agentName: '哈基米',
        channelId: 'antigravity',
        channelName: 'Antigravity',
        series: 1,
        tokens: 48_000_000,
        shareOfAgent: 1,
        shareOfChannel: 0.67,
        primaryModel: 'Gemini 3 Pro',
        costUSD: 28.5,
        priced: true,
      },
    ],
    costLedger: [
      { label: 'Antigravity', series: 1, tokens: 72_000_000, costUSD: 42.5, priced: true, pct: 60 },
    ],
  };
}

vi.mock('./home/useHomeTelemetry', () => ({
  useHomeTelemetry: (range: HomeTimeRange, selection: HomeSelection) => {
    mocks.lastRange = range;
    mocks.lastSelection = selection;
    return {
      snapshot: createSnapshot(range, selection),
      refresh: mocks.refresh,
    };
  },
}));

vi.mock('@/infrastructure/i18n/hooks/useI18n', () => ({
  useI18n: () => ({ t: (k: string) => k, formatNumber: String, resolvedTimeZone: 'Asia/Shanghai', currentLanguage: 'zh-CN' }),
}));

vi.mock('@/infrastructure/appearance', () => ({
  isPrismAppearanceId: (id: string) => id.startsWith('flint-prism-'),
  useAppearance: () => ({
    appearances: [
      { id: 'flint-prism-obsidian', name: 'Obsidian', mode: 'dark', source: 'builtin' },
      { id: 'flint-prism-crystal', name: 'Crystal', mode: 'light', source: 'builtin' },
    ],
    selectedAppearanceId: mocks.selectedAppearanceId,
    select: mocks.selectAppearance,
  }),
}));

vi.mock('@/shared/notification-system', () => ({
  useNotification: () => ({ success: mocks.notifySuccess, error: vi.fn() }),
}));

vi.mock('@/infrastructure/config/services/CharacterPackService', () => ({
  useCharacterPacks: () => ({ assistantPackId: 'tufts' }),
}));

vi.mock('@/shared/character-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/shared/character-engine')>();
  return {
    ...actual,
    SceneGraphCharacter: () => <svg data-testid="mock-character" />,
  };
});

let root: Root;
let container: HTMLDivElement;

const render = (isActive = true) => act(async () => {
  root.render(<PersonalOverviewScene isActive={isActive} />);
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.selectAppearance.mockReset();
  mocks.notifySuccess.mockReset();
  mocks.refresh.mockReset();
  mocks.selectedAppearanceId = 'flint-prism-obsidian';
  mocks.lastRange = '90d';
  mocks.lastSelection = null;
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('PersonalOverviewScene unified telemetry home', () => {
  it('renders heatmap constellation, twin 3D flip cards, and figurine topology stage', async () => {
    await render();
    expect(container.querySelector('[data-testid="flint-home-root"]')?.getAttribute('data-home-mode')).toBe('dark');
    expect(container.querySelector('[data-testid="flint-home-streak"]')?.textContent).toContain('7');
    expect(container.querySelector('[data-testid="flint-home-total-tokens"]')?.textContent).toContain('120M');
    expect(container.querySelector('[data-testid="flint-home-cache-pct"]')?.textContent).toBe('95%');
    expect(container.querySelector('[data-testid="flint-home-agent-hajimi"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="flint-home-channel-antigravity"]')).not.toBeNull();
  });

  it('switches time range, flips 3D metric cards, and links agent/channel selection', async () => {
    await render();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-range-7d"]')?.click();
    });
    expect(mocks.lastRange).toBe('7d');

    const cacheCard = container.querySelector<HTMLElement>('[data-testid="flint-home-flip-cache"]')!;
    expect(cacheCard.classList.contains('is-flipped')).toBe(false);
    await act(async () => { cacheCard.click(); });
    expect(cacheCard.classList.contains('is-flipped')).toBe(true);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-agent-hajimi"]')?.click();
    });
    expect(mocks.lastSelection).toEqual({ type: 'agent', id: 'hajimi' });
    expect(container.querySelector('[data-testid="flint-home-clear-focus"]')?.textContent).toContain('哈基米');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-topo-reset"]')?.click();
    });
    expect(mocks.lastSelection).toBeNull();
  });

  it('toggles appearance theme and opens the telemetry poster modal', async () => {
    await render();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-theme-toggle"]')?.click();
    });
    expect(mocks.selectAppearance).toHaveBeenCalledWith('flint-prism-crystal');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-open-poster"]')?.click();
    });
    expect(container.querySelector('[data-testid="flint-home-poster-modal"]')).not.toBeNull();
  });
});
