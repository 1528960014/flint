// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { superAgentApi, useSuperAgentStore } from '@/core/super-agent';
import { tokenUsageStatisticsApi, TokenUsageStatisticsUnavailableError } from '@/infrastructure/api/tokenUsageStatisticsApi';
import { useHomeTelemetry } from './useHomeTelemetry';

vi.mock('@/infrastructure/contexts/WorkspaceContext', () => {
  const workspace = { allAssistantWorkspacesList: [] };
  return { useOptionalWorkspaceContext: () => workspace };
});
vi.mock('@/infrastructure/config/services/CharacterPackService', () => ({
  useCharacterPacks: () => ({ assistantPackId: 'tufts' }),
}));
vi.mock('@/shared/character-engine', async importOriginal => ({
  ...await importOriginal<typeof import('@/shared/character-engine')>(),
  loadPackManifest: vi.fn().mockResolvedValue(null),
}));

function Home({ active }: { active: boolean }) {
  const { refresh } = useHomeTelemetry('7d', null, 'UTC', active);
  return <button onClick={refresh}>Refresh</button>;
}

it('releases the real Super-Agent subscription on deactivation and every unmount, without reacquiring on refresh', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(tokenUsageStatisticsApi, 'getStatistics').mockRejectedValue(new TokenUsageStatisticsUnavailableError());
  const stop = vi.fn();
  const listen = vi.spyOn(superAgentApi, 'listenUpdated').mockReturnValue(stop);
  const overview = vi.spyOn(superAgentApi, 'overview');
  const subscribed = () => useSuperAgentStore.getState().subscribed;
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Home active={false} />));
    expect(subscribed()).toBe(false);
    expect(listen).not.toHaveBeenCalled();

    for (let cycle = 1; cycle <= 3; cycle++) {
      await act(async () => root.render(<Home active />));
      expect(subscribed()).toBe(true);
      expect(listen).toHaveBeenCalledTimes(cycle);

      overview.mockClear();
      await act(async () => container.querySelector('button')!.click());
      expect(overview).toHaveBeenCalled();
      expect(listen).toHaveBeenCalledTimes(cycle);
      expect(stop).toHaveBeenCalledTimes(cycle - 1);

      // Exercise both retained-scene deactivation and removal of an active Home.
      if (cycle === 1) {
        await act(async () => root.render(<Home active={false} />));
        expect(subscribed()).toBe(false);
      }
      await act(async () => root.render(null));
      expect(subscribed()).toBe(false);
      expect(stop).toHaveBeenCalledTimes(cycle);
    }
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(['resolves', 'rejects'])('coalesces bursts, handles a pending read that %s, and releases its listener', async outcome => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const stats = {
    totalRequests: 1, totalSessions: 1, totalTokens: 10, mainTokens: 10,
    totalInputTokens: 9, totalOutputTokens: 1, totalCachedTokens: 0, totalCacheWriteTokens: 0,
    totalCacheReportedInputTokens: 9, byGroup: [], byEndpoint: [], byModel: [], byChannel: [], byAssistant: [],
    byAssistantChannel: [], hourOfDay: Array<number>(24).fill(0), trend: [], granularity: 'day' as const,
  };
  const get = vi.spyOn(tokenUsageStatisticsApi, 'getStatistics').mockResolvedValue(stats);
  const stop = vi.fn();
  const listen = vi.spyOn(tokenUsageStatisticsApi, 'listenUpdates').mockReturnValue(stop);
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(<Home active />));
    expect(get).toHaveBeenCalledTimes(1);
    const invalidate = listen.mock.calls[0][0];
    let settle!: () => void;
    get.mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'resolves' ? resolve(stats) : reject(new Error('transient read failure'));
    }));
    await act(async () => {
      for (let i = 0; i < 100; i++) invalidate();
      vi.advanceTimersByTime(750);
    });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => {
      invalidate();
      vi.advanceTimersByTime(750);
      invalidate();
      vi.advanceTimersByTime(750);
    });
    expect(get).toHaveBeenCalledTimes(2);
    await act(async () => settle());
    expect(get).toHaveBeenCalledTimes(3);
    invalidate();
    await act(async () => root.render(<Home active={false} />));
    expect(stop).toHaveBeenCalledTimes(1);
    invalidate(); // A late event from the previous surface is inert.
    vi.advanceTimersByTime(60_000);
    expect(get).toHaveBeenCalledTimes(3);
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
