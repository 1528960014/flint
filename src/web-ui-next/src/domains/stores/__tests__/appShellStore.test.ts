import { beforeEach, describe, expect, it } from 'vitest';
import { DaemonEventStream } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import {
  attachAppShellEventBridge,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  useAppShellStore,
} from '../appShellStore';

describe('appShellStore', () => {
  beforeEach(() => {
    window.localStorage.clear();
    domainEventBus.clear();
    useAppShellStore.getState().reset();
  });

  it('toggles sidebar and clamps sidebarWidth to allowed bounds', () => {
    const store = useAppShellStore.getState();
    expect(store.sidebarOpen).toBe(true);

    store.toggleSidebar();
    expect(useAppShellStore.getState().sidebarOpen).toBe(false);

    store.setSidebarWidth(100);
    expect(useAppShellStore.getState().sidebarWidth).toBe(MIN_SIDEBAR_WIDTH);

    store.setSidebarWidth(999);
    expect(useAppShellStore.getState().sidebarWidth).toBe(MAX_SIDEBAR_WIDTH);
  });

  it('keeps settings modal and search palette mutually exclusive', () => {
    const store = useAppShellStore.getState();
    store.openSettings('models');
    expect(useAppShellStore.getState().settingsOpen).toBe(true);
    expect(useAppShellStore.getState().activeSettingsTab).toBe('models');
    expect(useAppShellStore.getState().searchOpen).toBe(false);

    store.setSearchOpen(true);
    expect(useAppShellStore.getState().searchOpen).toBe(true);
    expect(useAppShellStore.getState().settingsOpen).toBe(false);
  });

  it('syncs daemon state and domainEventBus events via attachAppShellEventBridge', () => {
    const stream = new DaemonEventStream();
    const dispose = attachAppShellEventBridge(stream);

    domainEventBus.emit('settings:openRequested', { tab: 'shortcuts' });
    expect(useAppShellStore.getState().settingsOpen).toBe(true);
    expect(useAppShellStore.getState().activeSettingsTab).toBe('shortcuts');

    domainEventBus.emit('workspace:activated', { workspaceId: 'ws-42', rootPath: '/repo' });
    expect(useAppShellStore.getState().activeSpaceId).toBe('ws-42');

    domainEventBus.emit('toast:push', { title: 'Saved', tone: 'success' });
    expect(useAppShellStore.getState().toasts).toHaveLength(1);
    const toastId = useAppShellStore.getState().toasts[0]?.id;
    expect(toastId).toBeTruthy();
    if (toastId) useAppShellStore.getState().dismissToast(toastId);
    expect(useAppShellStore.getState().toasts).toHaveLength(0);

    useAppShellStore.getState().setDaemonConnection('disconnected', 'pipe closed', 2);
    expect(useAppShellStore.getState().daemonState).toBe('disconnected');
    expect(useAppShellStore.getState().daemonDetail).toBe('pipe closed');

    dispose();
  });
});
