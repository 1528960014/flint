// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useMiniAppStore } from '../miniAppStore';
import MiniAppLibraryView from './MiniAppLibraryView';

const listMiniApps = vi.hoisted(() => vi.fn());
vi.mock('@/infrastructure/api/service-api/SparkAPI', () => ({
  sparkAPI: { listMiniApps, workerListRunning: async () => [] },
}));
vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, currentLanguage: 'en-US', formatNumber: String }),
}));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({
  useCurrentWorkspace: () => ({ workspace: null, workspacePath: null }),
}));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => ({}) }));
vi.mock('@/app/hooks/useSceneManager', () => ({ useSceneManager: () => ({ openTabs: [] }) }));
vi.mock('@/app/hooks/useGallerySceneAutoRefresh', () => ({ useGallerySceneAutoRefresh: () => {} }));
vi.mock('../hooks/useMiniAppActivity', () => ({ useMiniAppActivity: () => [] }));
vi.mock('../hooks/useMiniAppCreation', () => ({ useMiniAppCreation: () => ({ creating: false }) }));
vi.mock('../hooks/useMiniAppLaunch', () => ({ useMiniAppLaunch: () => ({ busyAppIds: [] }) }));
vi.mock('../sparkSurfaceLauncher', () => ({ openSparkInTile: vi.fn() }));

it('renders a title-only legacy Spark and safely filters it with malformed search metadata', async () => {
  // The host can return older catalog JSON, not just rows conforming to today's SparkMeta.
  const legacy = {
    id: 'legacy-17', title: 'Pocket Atlas', description: 12, tags: [null, 3],
    i18n: { locales: { 'en-US': { description: {}, tags: [false] } } },
  };
  const current = {
    id: 'clock', name: 'Clock', description: 'Time', icon: 'clock', category: 'utilities',
    tags: [], permissions: {}, version: 1, created_at: 1, updated_at: 1,
  };
  listMiniApps.mockResolvedValueOnce([legacy, current]);
  const previous = useMiniAppStore.getState();
  useMiniAppStore.setState({ apps: [], catalogSurfaceId: null, loading: false });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const cardNames = () => Array.from(host.querySelectorAll('[role="listitem"] [data-openbitfun-part="title"]'),
    (title) => title.textContent);

  try {
    await act(async () => root.render(<MiniAppLibraryView />));
    expect(cardNames().sort()).toEqual(['Clock', 'Pocket Atlas']);

    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    const search = (query: string) => act(() => {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    search('aTLaS');
    expect(cardNames()).toEqual(['Pocket Atlas']);
    // A miss must scan past the legacy title and all its malformed metadata.
    search('clock');
    expect(cardNames()).toEqual(['Clock']);
    search('no matches');
    expect(cardNames()).toEqual([]);
    expect(host.textContent).toContain('empty.noMatch');
  } finally {
    act(() => root.unmount());
    host.remove();
    useMiniAppStore.setState(previous);
    vi.unstubAllGlobals();
  }
});
