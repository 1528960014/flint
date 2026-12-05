/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useMiniAppStore } from '../miniAppStore';
import { useMiniAppNavigationStore } from '../miniAppNavigationStore';
import MiniAppLibraryView from './MiniAppLibraryView';

const mocks = vi.hoisted(() => ({
  remote: false,
  openApp: vi.fn(), deleteMiniApp: vi.fn(), renameMiniApp: vi.fn(), error: vi.fn(), success: vi.fn(),
  systemInstall: vi.fn(), progress: vi.fn(),
  listMiniApps: vi.fn(), workerListRunning: vi.fn(),
  refetch: undefined as undefined | (() => Promise<void>),
}));
vi.mock('@/infrastructure/i18n', () => ({ useI18n: () => ({
  t: (key: string) => key, currentLanguage: 'en-US', formatNumber: String,
}) }));
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => ({ useCurrentWorkspace: () => ({ workspace: {}, workspacePath: '/project' }) }));
vi.mock('@/shared/types', () => ({ isRemoteWorkspace: () => mocks.remote }));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => mocks }));
vi.mock('@/app/hooks/useSceneManager', () => ({ useSceneManager: () => ({ openTabs: [], closeScene: vi.fn() }) }));
vi.mock('@/app/hooks/useGallerySceneAutoRefresh', () => ({
  useGallerySceneAutoRefresh: ({ refetch }: { refetch: () => Promise<void> }) => { mocks.refetch = refetch; },
}));
vi.mock('../hooks/useMiniAppActivity', () => ({ useMiniAppActivity: () => [] }));
vi.mock('../hooks/useMiniAppCreation', () => ({ useMiniAppCreation: () => ({ creating: false, createMiniApp: vi.fn() }) }));
vi.mock('../hooks/useMiniAppLaunch', () => ({ useMiniAppLaunch: () => ({ supported: !mocks.remote, busyAppIds: [], openApp: mocks.openApp }) }));
vi.mock('../components/MiniAppSystemAppActions', () => ({ MiniAppSystemAppActions: () => null }));
vi.mock('@/shared/utils/motionPreference', () => ({ getInteractionMotion: () => 'none' }));
vi.mock('@/infrastructure/api/service-api/MiniAppAPI', () => ({ miniAppAPI: mocks }));
vi.mock('@/infrastructure/api/service-api/MiniAppPresentationAPI', () => ({
  hasLocalMiniAppPresentation: () => false, miniAppPresentationAPI: { install: mocks.systemInstall },
}));
vi.mock('../utils/miniAppSystemIcon', () => ({ renderMiniAppSystemIcon: () => '<svg />' }));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: {} }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: () => ({ onDragDropEvent: () => Promise.resolve(vi.fn()) }) }));

const app: MiniAppMeta = {
  id: 'notes', name: 'Notes', description: 'Write notes', icon: 'box', category: 'utilities',
  tags: [], version: 1, permissions: {}, created_at: 1, updated_at: 1,
};
let root: Root;
let container: HTMLDivElement;
const page = () => container.querySelector<HTMLElement>('[data-testid="miniapp-detail-page"]');
const button = (text: string, parent: ParentNode = container) => [...parent.querySelectorAll('button')].find(item => item.textContent === text)!;
const render = () => act(async () => {
  root.render(<MiniAppLibraryView />);
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  useMiniAppNavigationStore.setState({ pinnedAppIdsBySurface: {} });
  mocks.remote = false;
  mocks.deleteMiniApp.mockReset().mockResolvedValue(undefined);
  mocks.renameMiniApp.mockReset().mockImplementation(async (appId: string, displayName: string | null) => ({
    ...app,
    id: appId,
    display_name: displayName ?? undefined,
  }));
  mocks.listMiniApps.mockResolvedValue([app]);
  mocks.workerListRunning.mockResolvedValue([]);
  mocks.systemInstall.mockResolvedValue({ path: '/Applications/Notes.app' });
  mocks.progress.mockReturnValue({ complete: mocks.success, fail: mocks.error, cancel: vi.fn() });
  useMiniAppStore.setState({ apps: [app], catalogSurfaceId: 'local', loading: false, customizingAppIds: [], runningWorkerIds: [] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('MiniApp detail page navigation', () => {
  it('loads the Spark catalog immediately on first mount if startup sync has not populated the surface', async () => {
    useMiniAppStore.setState({ apps: [], catalogSurfaceId: null, loading: false });
    await render();
    expect(mocks.listMiniApps).toHaveBeenCalledTimes(1);
    expect(mocks.workerListRunning).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.miniapp-installed-card')?.textContent).toContain('Notes');
  });

  it.each([{ apps: [] }, { apps: [app] }])('retains installed content throughout a pending return refresh: $apps.length entries', async ({ apps }) => {
    vi.useFakeTimers();
    useMiniAppStore.setState({ apps });
    await render();
    const card = container.querySelector('.miniapp-installed-card');
    let finish!: (apps: MiniAppMeta[]) => void;
    mocks.listMiniApps.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    let refresh!: Promise<void>;
    await act(async () => { refresh = mocks.refetch!(); });
    expect(useMiniAppStore.getState().loading).toBe(false);
    expect(container.querySelector('.gallery-skeleton')).toBeNull();
    if (card) expect(container.querySelector('.miniapp-installed-card')).toBe(card);
    else expect(container.textContent).toContain('library.empty');
    await act(async () => { finish([{ ...app, name: 'Refreshed' }]); await refresh; });
    expect(container.querySelector('.miniapp-installed-card')?.textContent).toContain('Refreshed');
  });

  it('does not clear another catalog load while a return refresh finishes', async () => {
    vi.useFakeTimers();
    useMiniAppStore.setState({ apps: [], loading: true });
    await render();
    await act(async () => { await mocks.refetch!(); });
    expect(useMiniAppStore.getState().loading).toBe(true);
  });

  it.each([{ apps: [] }, { apps: [app] }])('finishes the installed refresh: $apps.length entries', async ({ apps }) => {
    vi.useFakeTimers();
    mocks.listMiniApps.mockResolvedValue(apps);
    useMiniAppStore.setState({ apps });
    await render();
    await act(async () => { await mocks.refetch!(); });
    expect(mocks.listMiniApps).toHaveBeenCalledOnce();
    expect(mocks.workerListRunning).toHaveBeenCalledOnce();
    expect(useMiniAppStore.getState().apps).toEqual(apps);
    expect(useMiniAppStore.getState().loading).toBe(false);
    expect(container.querySelector('.gallery-skeleton')).toBeNull();
    expect(container.querySelector('[role="list"][aria-busy="true"]')).toBeNull();
    if (apps.length) expect(container.querySelector('.miniapp-installed-card')?.textContent).toContain('Notes');
    else expect(container.textContent).toContain('library.empty');
  });

  it('uses notification-center feedback when adding a system app from the card menu', async () => {
    await render();
    const more = container.querySelector<HTMLButtonElement>('[aria-label="presentation.moreActions"]')!;
    await act(async () => more.click());
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="presentation.moreActions"]')!;
    await act(async () => button('presentation.install', menu).click());
    expect(mocks.systemInstall).toHaveBeenCalledExactlyOnceWith('notes', '/project', '<svg />');
    expect(mocks.progress).toHaveBeenCalledWith({
      title: 'presentation.install', message: 'presentation.installing', progressMode: 'text-only',
    });
    expect(mocks.success).toHaveBeenCalledExactlyOnceWith('presentation.installed');
  });

  it('opens installed details in the scene and restores the list position and focus on return', async () => {
    await render();
    const search = container.querySelector<HTMLInputElement>('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'Notes');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const scrollArea = container.querySelector<HTMLElement>('.gallery-layout__body')!;
    scrollArea.scrollTop = 180;
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="library.viewDetails"]')!;
    trigger.focus();
    await act(async () => trigger.click());
    expect(page()?.querySelector('h1')?.textContent).toBe('Notes');
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(trigger.closest('[hidden]')).not.toBeNull();
    expect(scrollArea.scrollTop).toBe(0);
    expect(document.activeElement).toBe(page());
    await act(async () => button('detail.back').click());
    expect(page()).toBeNull();
    expect(trigger.closest('[hidden]')).toBeNull();
    expect(scrollArea.scrollTop).toBe(180);
    expect(document.activeElement).toBe(trigger);
    expect(search.value).toBe('Notes');
  });

  it('separates installed card details from launch and confirmed deletion', async () => {
    await render();
    const currentCard = () => container.querySelector('.miniapp-installed-card')!;
    const card = currentCard();
    const launch = card.querySelector<HTMLButtonElement>('[aria-label="card.start"]')!;
    const remove = async () => {
      await act(async () => currentCard().querySelector<HTMLButtonElement>('[aria-label="presentation.moreActions"]')!.click());
      const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="presentation.moreActions"]')!;
      await act(async () => button('card.delete', menu).click());
    };
    expect(card.querySelectorAll('[data-openbitfun-part="actions"] button')).toHaveLength(3);
    expect(launch.className).toContain('miniapp-installed-card__primary');
    await act(async () => card.querySelector<HTMLButtonElement>('[aria-label="library.viewDetails"]')!.click());
    expect(page()?.querySelector('h1')?.textContent).toBe('Notes');
    await act(async () => button('navigation.add').click());
    expect(useMiniAppNavigationStore.getState().pinnedAppIdsBySurface.local).toEqual(['notes']);
    expect(mocks.openApp).not.toHaveBeenCalled();
    await act(async () => button('detail.back').click());
    expect(container.querySelector('[data-testid="spark-pinned-section"] .spark-dock__item')).not.toBeNull();
    await act(async () => currentCard().querySelector<HTMLButtonElement>('[aria-label="card.start"]')!.click());
    expect(mocks.openApp).toHaveBeenCalledWith('notes', 'tab', 'box', expect.objectContaining({ element: expect.any(HTMLButtonElement) }));
    expect(page()).toBeNull();

    await remove();
    let confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    expect(mocks.deleteMiniApp).not.toHaveBeenCalled();
    await act(async () => button('confirmDelete.cancel', confirm).click());
    expect(useMiniAppStore.getState().apps).toHaveLength(1);
    expect(useMiniAppNavigationStore.getState().pinnedAppIdsBySurface.local).toEqual(['notes']);
    expect(mocks.deleteMiniApp).not.toHaveBeenCalled();

    await remove();
    confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    await act(async () => button('confirmDelete.confirm', confirm).click());
    expect(mocks.deleteMiniApp).toHaveBeenCalledWith('notes');
    expect(useMiniAppStore.getState().apps).toHaveLength(0);
    expect(useMiniAppNavigationStore.getState().pinnedAppIdsBySurface.local).toEqual([]);
    expect(page()).toBeNull();
  });

  it('opens a supplied homepage app directly in details and returns through its caller', async () => {
    const onBack = vi.fn();
    useMiniAppStore.setState({ apps: [] });
    await act(async () => root.render(<MiniAppLibraryView initialDetailApp={app}
      onDetailBack={onBack} detailBackLabel="Back home" />));
    expect(page()?.querySelector('h1')?.textContent).toBe('Notes');
    expect(mocks.openApp).not.toHaveBeenCalled();
    await act(async () => button('Back home').click());
    expect(onBack).toHaveBeenCalledOnce();
    expect(page()).toBeNull();
  });

  it.each(['tab', 'window'] as const)('waits for a destination choice before launching details in a %s', async kind => {
    await act(async () => root.render(<MiniAppLibraryView initialDetailApp={app} />));
    const start = button('detail.start', page()!);
    expect(start.dataset.openbitfunVariant).toBe('outline');
    expect(start.getAttribute('aria-expanded')).toBe('false');
    await act(async () => start.click());
    expect(page()).not.toBeNull();
    expect(mocks.openApp).not.toHaveBeenCalled();
    expect(start.getAttribute('aria-expanded')).toBe('true');
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="detail.start"]')!;
    expect(menu).not.toBeNull();
    await act(async () => button(kind === 'tab' ? 'presentation.openTab' : 'presentation.openWindow', menu).click());
    expect(mocks.openApp).toHaveBeenCalledExactlyOnceWith('notes', kind, 'box', expect.objectContaining({ element: expect.any(HTMLButtonElement) }));
    // Keep the action's context mounted while the host checks for a transfer.
    expect(page()?.querySelector('h1')?.textContent).toBe('Notes');
  });

  it('disables the independent-window menu choice on remote surfaces and permits in-app launch', async () => {
    mocks.remote = true;
    await act(async () => root.render(<MiniAppLibraryView initialDetailApp={app} />));
    await act(async () => button('detail.start', page()!).click());
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="detail.start"]')!;
    const windowChoice = button('presentation.openWindow', menu);
    expect(windowChoice.disabled).toBe(true);
    await act(async () => windowChoice.click());
    expect(mocks.openApp).not.toHaveBeenCalled();
    await act(async () => button('presentation.openTab', menu).click());
    expect(mocks.openApp).toHaveBeenCalledExactlyOnceWith('notes', 'tab', 'box', expect.objectContaining({ element: expect.any(HTMLButtonElement) }));
  });

  it('requires confirmation before uninstalling from details', async () => {
    await act(async () => root.render(<MiniAppLibraryView initialDetailApp={app} />));
    await act(async () => button('detail.uninstall', page()!).click());
    const confirm = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(confirm).not.toBeNull();
    expect(mocks.deleteMiniApp).not.toHaveBeenCalled();
    await act(async () => button('confirmDelete.confirm', confirm).click());
    expect(mocks.deleteMiniApp).toHaveBeenCalledExactlyOnceWith('notes');
    expect(page()).toBeNull();
  });

  it('keeps workspace-dependent apps unavailable to launch from a remote workspace', async () => {
    mocks.remote = true;
    useMiniAppStore.setState({ apps: [{ ...app, permissions: { fs: { read: ['{workspace}'] } } }] });
    await render();
    const launch = container.querySelector<HTMLButtonElement>('.miniapp-installed-card [aria-label="card.start"]')!;
    expect(launch.disabled).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="presentation.moreActions"]')!.click());
    const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="presentation.moreActions"]')!;
    expect(button('card.delete', menu).disabled).toBe(false);
    expect(button('presentation.install', menu).disabled).toBe(true);
    await act(async () => button('presentation.install', menu).click());
    expect(mocks.systemInstall).not.toHaveBeenCalled();
    await act(async () => launch.click());
    expect(mocks.openApp).not.toHaveBeenCalled();
  });

  it('normalizes legacy/localized categories into filter pills and renders emoji and zap icons', async () => {
    const legacyApps: MiniAppMeta[] = [
      { ...app, id: 'snap-shelf', name: 'SnapShelf', icon: 'Image', category: 'utility' },
      { ...app, id: 'relay', name: 'LAN Relay', icon: 'zap', category: 'utilities' },
      { ...app, id: 'gomoku', name: 'Gomoku', icon: '⚫', category: '游戏' },
      { ...app, id: 'pomo', name: 'Pomodoro', icon: '🍅', category: 'productivity' },
    ];
    useMiniAppStore.setState({ apps: legacyApps });
    await render();

    const pills = [...container.querySelectorAll<HTMLButtonElement>('[data-openbitfun-part="categoryFilters"] button')];
    const pillSummary = pills.map(btn => btn.textContent?.trim());
    expect(pillSummary).toContain('categories.all4');
    expect(pillSummary).toContain('categories.utilities2');
    expect(pillSummary).toContain('categories.entertainment1');
    expect(pillSummary).toContain('categories.productivity1');
    expect(pillSummary.some(text => text?.includes('categories.other'))).toBe(false);

    const emojis = [...container.querySelectorAll('.miniapp-icon-emoji')].map(el => el.textContent);
    expect(emojis).toEqual(['⚫', '🍅']);

    const entertainmentPill = pills.find(btn => btn.textContent?.includes('categories.entertainment'))!;
    await act(async () => entertainmentPill.click());
    expect(container.querySelectorAll('.miniapp-installed-card')).toHaveLength(1);
    expect(container.querySelector('.miniapp-installed-card')?.textContent).toContain('Gomoku');
  });

  it('renames a Spark inline from the card menu and resets to the default localized name', async () => {
    const localizedApp: MiniAppMeta = {
      ...app,
      i18n: { locales: { 'en-US': { name: 'Localized Notes' } } },
    };
    useMiniAppStore.setState({ apps: [localizedApp] });
    mocks.renameMiniApp.mockImplementation(async (_appId: string, displayName: string | null) => ({
      ...localizedApp,
      display_name: displayName ?? undefined,
    }));
    await render();
    expect(container.querySelector('.miniapp-installed-card__name')?.textContent).toBe('Localized Notes');

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="presentation.moreActions"]')!.click());
    let menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="presentation.moreActions"]')!;
    await act(async () => button('card.rename', menu).click());

    const input = container.querySelector<HTMLInputElement>('.miniapp-installed-card__rename-input')!;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'My Daily Notes');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(mocks.renameMiniApp).toHaveBeenCalledWith('notes', 'My Daily Notes');
    expect(container.querySelector('.miniapp-installed-card__name')?.textContent).toBe('My Daily Notes');

    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="presentation.moreActions"]')!.click());
    menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="presentation.moreActions"]')!;
    await act(async () => button('card.resetName', menu).click());
    expect(mocks.renameMiniApp).toHaveBeenCalledWith('notes', null);
    expect(container.querySelector('.miniapp-installed-card__name')?.textContent).toBe('Localized Notes');
  });

  it('toggles between grid and list view modes', async () => {
    await render();
    expect(container.querySelector('.miniapp-gallery__list--list')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="library.viewList"]')!.click());
    expect(container.querySelector('.miniapp-gallery__list--list')).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="library.viewGrid"]')!.click());
    expect(container.querySelector('.miniapp-gallery__list--list')).toBeNull();
  });
});
