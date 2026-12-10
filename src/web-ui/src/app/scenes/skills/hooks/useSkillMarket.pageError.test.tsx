// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SkillMarketItem } from '@/infrastructure/config/types';
import { useSkillMarket } from './useSkillMarket';

const querySkillMarkets = vi.hoisted(() => vi.fn());
vi.mock('@/infrastructure/api', () => ({ configAPI: { querySkillMarkets } }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { onConfigChange: () => () => {} },
}));
vi.mock('@/infrastructure/hooks/useWorkspaceManagerSync', () => ({
  useWorkspaceManagerSync: () => ({ workspace: null, hasWorkspace: false, isRemoteWorkspace: false }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({}) }));

const skills: SkillMarketItem[] = Array.from({ length: 40 }, (_, index) => ({
  id: `skill-${index}`, installId: `source@skill-${index}`, name: `Skill ${index}`,
  source: 'source', description: '', url: '', installs: 0,
}));
const installedMarketIds = new Set<string>();
let market: ReturnType<typeof useSkillMarket>;
let root: Root;

function Harness({ pageSize }: { pageSize: number }) {
  market = useSkillMarket({ searchQuery: 'skill', installedMarketIds, pageSize });
  return null;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.createElement('div'));
  querySkillMarkets.mockReset().mockResolvedValueOnce({ skills: skills.slice(0, 20), sourceErrors: [] });
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it.each(['rejected request', 'incomplete source response'])(
  'keeps the displayed page on %s and retries the failed range after resize',
  async (failure) => {
    const error = 'Catalog unavailable';
    if (failure === 'rejected request') querySkillMarkets.mockRejectedValueOnce(new Error(error));
    else querySkillMarkets.mockResolvedValueOnce({ skills: skills.slice(0, 5), sourceErrors: [error] });
    querySkillMarkets.mockResolvedValueOnce({ skills, sourceErrors: [] });

    await act(async () => root.render(<Harness pageSize={10} />));
    await act(async () => market.goToPage(1));
    await act(async () => market.goToNextPage());
    expect(market.pageError).toBe(error);
    expect(market.marketError).toBeNull();
    expect(market.loadingMore).toBe(false);
    expect(market.currentPage).toBe(1);
    expect(market.marketSkills).toEqual(skills.slice(10, 20));
    expect(market.totalLoaded).toBe(20);
    expect(market.hasMore).toBe(true);

    await act(async () => root.render(<Harness pageSize={5} />));
    await act(async () => { await market.retryPage(); });
    expect(querySkillMarkets.mock.calls).toEqual([['skill', 20], ['skill', 40], ['skill', 40]]);
    expect(market.currentPage).toBe(4);
    expect(market.marketSkills).toEqual(skills.slice(20, 25));
    expect(market.pageError).toBeNull();
  },
);
