/** @vitest-environment jsdom */
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PersonalOverviewScene from './PersonalOverviewScene';
import type { HomeSelection, HomeTelemetrySnapshot, HomeTimeRange } from './home/homeTelemetryTypes';
import type { VibeProviderQuota } from './home/useVibeQuotaProviders';

const mocks = vi.hoisted(() => ({
  selectAppearance: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  refresh: vi.fn(),
  refreshAntigravity: vi.fn(),
  inspectAntigravityAccount: vi.fn(),
  switchGlobalAntigravityAccount: vi.fn().mockResolvedValue(true),
  selectedAppearanceId: 'flint-prism-obsidian',
  lastRange: '7d' as HomeTimeRange,
  lastSelection: null as HomeSelection,
  lastAvatarStableKey: null as string | null,
  quotaOverride: null as Partial<VibeProviderQuota> | null,
}));

const mockAntigravityQuota: VibeProviderQuota = {
  providerId: 'antigravity',
  supported: true,
  freshness: 'live',
  status: 'ok',
  canDisplayLiveQuota: true,
  hasHistoricalQuota: false,
  viewingAccountId: 'acc-1',
  activeAccountId: 'acc-1',
  isViewingActiveAccount: true,
  accountEmail: 'demo@vibebar.dev',
  accountLabel: 'demo@vibebar.dev',
  accounts: [
    { id: 'acc-1', email: 'demo@vibebar.dev', label: 'demo@vibebar.dev', authKind: 'google_oauth', active: true, minRemaining: 82.8 },
  ],
  planLabel: 'Google OAuth',
  engineBadge: '官方 agy CLI',
  pools: [
    {
      id: 'gemini-0',
      name: 'Gemini Models',
      shortName: 'Gemini',
      description: 'Gemini 4 Neon · Gemini 4 Carbon',
      weekly: {
        id: 'wk',
        name: 'Weekly',
        window: 'weekly',
        remainingPercent: 82.8,
        usedPercent: 17.2,
        resetCountdown: '6d4h后重置',
        resetPassed: false,
      },
      fiveHour: {
        id: '5h',
        name: '5H',
        window: '5h',
        remainingPercent: 95.8,
        usedPercent: 4.2,
        resetCountdown: '3h51m后重置',
        resetPassed: false,
      },
      otherWindows: [],
    },
  ],
  primaryPool: {
    id: 'gemini-0',
    name: 'Gemini Models',
    shortName: 'Gemini',
    description: 'Gemini 4 Neon · Gemini 4 Carbon',
    weekly: {
      id: 'wk',
      name: 'Weekly',
      window: 'weekly',
      remainingPercent: 82.8,
      usedPercent: 17.2,
      resetCountdown: '6d4h后重置',
      resetPassed: false,
    },
    fiveHour: {
      id: '5h',
      name: '5H',
      window: '5h',
      remainingPercent: 95.8,
      usedPercent: 4.2,
      resetCountdown: '3h51m后重置',
      resetPassed: false,
    },
    otherWindows: [],
  },
  tightestPool: null,
  checkedAt: '2026-12-16T00:00:00Z',
  staleLabel: '刚刚',
  refreshing: false,
  anyRefreshing: false,
  switchingAccount: false,
};

function createSnapshot(range: HomeTimeRange, selection: HomeSelection): HomeTelemetrySnapshot {
  const isAgentSelected = selection?.type === 'agent' && selection.id === 'hajimi';
  const isChannelSelected = selection?.type === 'channel' && selection.id === 'antigravity';
  const isOtherChannel = selection?.type === 'channel' && selection.id === 'deepseek';
  const focusTotal = isAgentSelected ? 48_000_000 : isChannelSelected ? 72_000_000 : isOtherChannel ? 48_000_000 : 120_000_000;
  return {
    range,
    loading: false,
    errorStatus: null,
    totalAll: 120_000_000,
    focusTotal,
    focusMain: Math.round(focusTotal * 0.8),
    focusSub: Math.round(focusTotal * 0.2),
    focusLabel: isAgentSelected ? '哈基米' : isChannelSelected ? 'Antigravity' : isOtherChannel ? 'DeepSeek' : null,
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
        focusTokens: 48_000_000,
        sessions: 28,
      }
      : null,
    focusChannel: isChannelSelected
      ? {
        id: 'antigravity',
        key: 'g-antigravity',
        name: 'Antigravity',
        protocol: 'acp:antigravity',
        globalPrimaryModel: 'gemini-4-neon',
        series: 1,
        priced: true,
        tokens: 72_000_000,
        focusTokens: 72_000_000,
        requests: 420,
        costUSD: 42.5,
        cacheRate: 0.91,
        subModels: [
          { name: 'gemini-4-neon', tokens: 72_000_000, requests: 420, costUSD: 42.5, priced: true, share: 1 },
        ],
      }
      : null,
    sessions: 42,
    requests: 640,
    cacheRead: 108_000_000,
    cacheReportedInput: 114_000_000,
    cacheHitPct: 94.7,
    cacheHitQuality: 'exact',
    cacheCoveragePct: 100,
    fresh: 6_000_000,
    input: 6_000_000,
    cacheWrite: 0,
    output: 6_000_000,
    pricedCostSum: 64.2,
    globalCostSum: 64.2,
    pricedTokens: focusTotal,
    unpricedTokens: 0,
    priceCoveragePct: 100,
    hasPricedUsage: true,
    unpricedChannels: 0,
    annualActivityReady: true,
    annualStatus: 'ready',
    currentStreak: 7,
    longestStreak: 19,
    peakHour: 21,
    hasHourlyData: true,
    heatDays: Array.from({ length: 364 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 11, 7) + i * 86_400_000).toISOString().slice(0, 10),
      total: i > 350 ? 3_000_000 : 0,
      inRange: true,
    })),
    monthLabels: ['12月', '2月', '4月', '6月', '8月', '10月', '12月'],
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      tokens: hour === 21 ? 20_000_000 : 2_000_000,
    })),
    trendBars: [
      { key: '2026-12-10', label: '周四', fullLabel: '周四 · 12-10', total: 10_000_000, input: 1_000_000, output: 500_000, cacheRead: 8_500_000, cacheWrite: 0, cacheHitRate: 0.89, cacheHitQuality: 'exact' },
      { key: '2026-12-16', label: '周三', fullLabel: '周三 · 12-16', total: 42_000_000, input: 2_000_000, output: 1_000_000, cacheRead: 39_000_000, cacheWrite: 0, cacheHitRate: 0.95, cacheHitQuality: 'exact', isToday: true },
    ],
    modelsLeaderboard: [
      {
        key: 'gemini-4-neon',
        name: 'gemini-4-neon',
        providerName: 'Antigravity',
        tokens: 72_000_000,
        inputTokens: 4_000_000,
        outputTokens: 2_000_000,
        cachedTokens: 66_000_000,
        cacheWriteTokens: 0,
        cacheHitRate: 0.96,
        cacheHitQuality: 'exact',
        requests: 420,
        costUSD: 42.5,
        priced: true,
        share: 0.6,
      },
    ],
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
        focusTokens: 48_000_000,
        sessions: 28,
      },
    ],
    channels: [
      {
        id: 'antigravity',
        key: 'g-antigravity',
        name: 'Antigravity',
        protocol: 'acp:antigravity',
        globalPrimaryModel: 'gemini-4-neon',
        series: 1,
        priced: true,
        tokens: 72_000_000,
        focusTokens: isOtherChannel ? 0 : 72_000_000,
        requests: isOtherChannel ? 0 : 420,
        costUSD: isOtherChannel ? 0 : 42.5,
        cacheRate: isOtherChannel ? null : 0.91,
        subModels: isOtherChannel ? [] : [
          { name: 'gemini-4-neon', tokens: 72_000_000, requests: 420, costUSD: 42.5, priced: true, share: 1 },
        ],
      },
      {
        id: 'deepseek',
        key: 'ch-deepseek',
        name: 'DeepSeek',
        protocol: 'openai',
        globalPrimaryModel: 'deepseek-v4',
        series: 2,
        priced: true,
        tokens: 48_000_000,
        focusTokens: isChannelSelected ? 0 : 48_000_000,
        requests: isChannelSelected ? 0 : 220,
        costUSD: isChannelSelected ? 0 : 21.7,
        cacheRate: isChannelSelected ? null : 0.85,
        subModels: isChannelSelected ? [] : [
          { name: 'deepseek-v4', tokens: 48_000_000, requests: 220, costUSD: 21.7, priced: true, share: 1 },
        ],
      },
    ],
    edges: [],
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

vi.mock('./home/useVibeQuotaProviders', () => ({
  isAntigravityChannel: (ch: { id?: string; key?: string; name?: string } | null | undefined) =>
    Boolean(ch && `${ch.id ?? ''} ${ch.key ?? ''} ${ch.name ?? ''}`.toLowerCase().includes('antigravity')),
  isOfficialAntigravityProtocol: (ch: { protocol?: string } | null | undefined) =>
    ch?.protocol === 'acp:antigravity' || ch?.protocol === 'acp:agy' || ch?.protocol === 'antigravity',
  useVibeQuotaProviders: () => {
    const resolvedQuota: VibeProviderQuota = mocks.quotaOverride
      ? { ...mockAntigravityQuota, ...mocks.quotaOverride }
      : mockAntigravityQuota;
    return {
      antigravity: resolvedQuota,
      inspectAntigravityAccount: mocks.inspectAntigravityAccount,
      switchGlobalAntigravityAccount: mocks.switchGlobalAntigravityAccount,
      refreshAntigravity: mocks.refreshAntigravity,
      getQuotaForChannel: (ch: { id?: string; key?: string; name?: string } | null | undefined) =>
        ch && `${ch.id ?? ''} ${ch.key ?? ''} ${ch.name ?? ''}`.toLowerCase().includes('antigravity')
          ? resolvedQuota
          : null,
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
  useNotification: () => ({ success: mocks.notifySuccess, error: mocks.notifyError }),
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: ({ name, stableKey }: { name?: string | null; stableKey?: string | null }) => {
    mocks.lastAvatarStableKey = stableKey ?? null;
    return <span data-testid="mock-assistant-avatar">{name}</span>;
  },
}));

let root: Root;
let container: HTMLDivElement;

const render = (isActive = true) => act(async () => {
  root.render(<PersonalOverviewScene isActive={isActive} />);
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.selectAppearance.mockReset();
  mocks.notifySuccess.mockReset();
  mocks.notifyError.mockReset();
  mocks.refresh.mockReset();
  mocks.refreshAntigravity.mockReset();
  mocks.inspectAntigravityAccount.mockReset();
  mocks.switchGlobalAntigravityAccount.mockReset().mockResolvedValue(true);
  mocks.selectedAppearanceId = 'flint-prism-obsidian';
  mocks.lastRange = '7d';
  mocks.lastSelection = null;
  mocks.lastAvatarStableKey = null;
  mocks.quotaOverride = null;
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

describe('PersonalOverviewScene VibeBar Bento dashboard', () => {
  it('renders hairline filter rail, assistants with stableKey, Smartisan VU meter, LED bank, silk spline trend chart, and hover-only model tooltips', async () => {
    await render();
    expect(container.querySelector('[data-testid="flint-home-root"]')?.getAttribute('data-home-mode')).toBe('dark');
    expect(container.querySelector('[data-testid="flint-home-total-tokens"]')?.textContent).toContain('1.20亿');
    expect(container.querySelector('[data-testid="flint-home-cache-pct"]')?.textContent).toBe('94.7%');
    expect(container.querySelector('[data-testid="flint-home-agent-hajimi"]')).not.toBeNull();
    expect(mocks.lastAvatarStableKey).toBe('ws-hajimi');
    expect(container.querySelector('[data-testid="flint-home-channel-antigravity"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="flint-home-vu-bezel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="flint-home-vu-needle"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="flint-home-led-bank"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="flint-home-chart-stage"]')?.getAttribute('data-chart-style')).toBe('spline');

    // Only silk spline chart is rendered — no multi-mode style picker
    expect(container.querySelector('.vb-style-picker')).toBeNull();
    expect(container.querySelector('[data-testid="flint-home-chart-style-spline"]')).toBeNull();
    expect(container.querySelector('[data-testid="flint-home-chart-style-spectrum"]')).toBeNull();
    expect(container.querySelector('[data-testid="flint-home-chart-style-pin"]')).toBeNull();

    // Model row tooltips opt out of global motion.scss popup-enter forwards fill so they stay hidden at rest
    const rowTips = container.querySelectorAll('.vb-row-tip[role="tooltip"]');
    expect(rowTips.length).toBeGreaterThan(0);
    rowTips.forEach((tip) => {
      expect(tip.getAttribute('data-motion')).toBe('presence');
    });

    // Guard against CSS regressions: low-specificity button reset & non-animated hidden row tooltips
    const scss = fs.readFileSync(path.resolve(__dirname, 'home/VibeBarHome.scss'), 'utf8');
    expect(scss).toContain(':where(.vb-home) button {');
    expect(scss).not.toMatch(/^\.vb-home button\s*\{/m);
    expect(scss).toMatch(/\.vb-row-tip\s*\{[\s\S]*?visibility:\s*hidden;[\s\S]*?animation:\s*none;/);

    // Clicking VU meter bezel triggers calibration + quota refresh
    await act(async () => {
      container.querySelector<HTMLDivElement>('[data-testid="flint-home-vu-bezel"]')?.click();
    });
    expect(mocks.refreshAntigravity).toHaveBeenCalledTimes(1);

    // Keyboard scrubbing updates in-place hero readout and scrub tag without blocking tooltip
    const stage = container.querySelector<HTMLDivElement>('[data-testid="flint-home-chart-stage"]');
    expect(stage).not.toBeNull();
    await act(async () => {
      stage?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="flint-home-scrub-tag"]')?.textContent).toBe('周四');
    expect(container.querySelector('[data-testid="flint-home-total-tokens"]')?.textContent).toContain('1000万');
    await act(async () => {
      stage?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="flint-home-scrub-tag"]')).toBeNull();
  });

  it('isolates non-Antigravity channels from Antigravity quota pools and links ranges, tabs, and assistants', async () => {
    await render();

    // Selecting DeepSeek must NOT leak Antigravity official quota pools into Models tab (P1-19)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-channel-deepseek"]')?.click();
    });
    expect(mocks.lastSelection).toEqual({ type: 'channel', id: 'deepseek' });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-tab-models"]')?.click();
    });
    const modelsViewText = container.querySelector('[data-testid="flint-home-models-view"]')?.textContent ?? '';
    expect(modelsViewText).toContain('home.modelsView.titleChannels');
    expect(modelsViewText).not.toContain('home.modelsView.titlePools');
    expect(modelsViewText).not.toContain('home.modelsView.titleHistoricalPools');
    expect(modelsViewText).not.toContain('GEMINI MODELS');

    // Switch back to overview & select Antigravity live quota
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-tab-overview"]')?.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-channel-antigravity"]')?.click();
    });
    expect(container.querySelector('[data-testid="flint-home-gauge-value"]')?.textContent).toBe('82.8%');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-range-30d"]')?.click();
    });
    expect(mocks.lastRange).toBe('30d');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-agent-hajimi"]')?.click();
    });
    expect(mocks.lastSelection).toEqual({ type: 'agent', id: 'hajimi' });
    expect(container.querySelector('[data-testid="flint-home-clear-focus"]')?.textContent).toContain('哈基米');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-clear-focus"]')?.click();
    });
    expect(mocks.lastSelection).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-tab-heatmap"]')?.click();
    });
    expect(container.querySelector('[data-testid="flint-home-streak"]')?.textContent).toContain('7');
  });

  it('omits private theme toggle and VibeBar branding, and syncs/toggles poster theme locally', async () => {
    await render();

    expect(container.querySelector('[data-testid="flint-home-theme-toggle"]')).toBeNull();
    expect(container.querySelector('.vb-sidebar')).toBeNull();
    expect(container.querySelector('.vb-source-strip')).toBeNull();
    expect(container.querySelector('.vb-hero-ribbon')).toBeNull();
    expect(container.querySelector('.vb-filter-rail')).not.toBeNull();
    expect(container.textContent).not.toContain('VibeBar');

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-open-poster"]')?.click();
    });
    const modal = document.querySelector('[data-testid="flint-home-poster-modal"]');
    expect(modal).not.toBeNull();
    expect(modal?.getAttribute('data-poster-mode')).toBe('dark');

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="flint-home-poster-mode-light"]')?.click();
    });
    expect(document.querySelector('[data-testid="flint-home-poster-modal"]')?.getAttribute('data-poster-mode')).toBe('light');
    expect(mocks.selectAppearance).not.toHaveBeenCalled();
  });

  it('uses custom Flint account popover without native select and preserves view-only inspection boundary (P1-16)', async () => {
    mocks.quotaOverride = {
      viewingAccountId: 'acc-2',
      activeAccountId: 'acc-1',
      isViewingActiveAccount: false,
      accountEmail: 'second@example.com',
      accountLabel: 'second@example.com',
      accounts: [
        { id: 'acc-1', email: 'first@example.com', label: 'first@example.com', authKind: 'google_oauth', active: true, minRemaining: 82.8 },
        { id: 'acc-2', email: 'second@example.com', label: 'second@example.com', authKind: 'google_oauth', active: false, minRemaining: 45.0 },
      ],
    };

    await render();

    expect(container.querySelector('select')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="flint-home-account-picker"]');
    expect(trigger).not.toBeNull();

    await act(async () => {
      trigger?.click();
    });
    expect(container.querySelector('[data-testid="flint-home-account-menu"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-account-option-acc-1"]')?.click();
    });
    expect(mocks.inspectAntigravityAccount).toHaveBeenCalledWith('acc-1');
    expect(mocks.switchGlobalAntigravityAccount).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="flint-home-account-menu"]')).toBeNull();

    // Explicit confirm button is required to switch the global active account
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="flint-home-confirm-switch-account"]')?.click();
    });
    expect(mocks.switchGlobalAntigravityAccount).toHaveBeenCalledWith('acc-2');
  });
});
