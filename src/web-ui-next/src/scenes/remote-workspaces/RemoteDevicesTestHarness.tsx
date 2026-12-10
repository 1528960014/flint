import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, vi } from 'vitest';
import { createPeerSurface } from '@/domains/remote-workspaces/peerScope';
import type {
  ControlSurface, DeviceCatalog, PeerCatalogWorkspace, PeerDevice, PeerDevices, PeerDevicesSnapshot, PeerHistoryPage,
} from '@/domains/remote-workspaces/peerTypes';
import { RemoteDevicesCard, type RemoteDevicesCardProps } from './RemoteDevicesCard';
import { RemoteDevicesPanel, type RemoteDevicesPanelProps } from './RemoteDevicesPanel';

export function device(deviceId: string, patch: Partial<PeerDevice> = {}): PeerDevice {
  return { deviceId, name: deviceId, kind: 'desktop', local: false, online: true, compatible: true, ...patch };
}

export function workspace(deviceId: string | null, workspaceId = 'w1'): PeerCatalogWorkspace {
  return {
    workspaceId, name: 'Project ' + workspaceId, rootPath: '/same/path',
    surface: {
      control: deviceId === null ? { kind: 'local' } : { kind: 'peer', deviceId },
      execution: { kind: 'ssh', connectionId: 'ssh-test', sshHost: 'build.test' },
    },
  };
}
export function page(titles: string[], nextCursor: string | null = null, reset = false): PeerHistoryPage {
  return { sessions: titles.map(title => ({ sessionId: title, title, updatedAt: null })), nextCursor, total: null, reset };
}
export function catalog(...workspaces: PeerCatalogWorkspace[]) {
  return {
    listWorkspaces: vi.fn<DeviceCatalog['listWorkspaces']>().mockResolvedValue(workspaces),
    listHistory: vi.fn<DeviceCatalog['listHistory']>().mockResolvedValue(page([])),
    dispose: vi.fn(),
  } satisfies DeviceCatalog;
}

export function fixture(patch: Partial<PeerDevicesSnapshot> = {}) {
  const surface = createPeerSurface();
  let snapshot: PeerDevicesSnapshot = {
    status: 'ready', allowed: false, account: 'signed-in', controlIntent: 'local', active: surface.current, connections: [], error: null,
    devices: [device('B'), device('local', { local: true }), device('A')], ...patch,
  };
  const listeners = new Set<() => void>();
  const stop = vi.fn();
  const devices = {
    start: vi.fn(() => stop),
    subscribe: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; },
    getSnapshot: () => snapshot,
    refresh: vi.fn<PeerDevices['refresh']>().mockResolvedValue(undefined),
    setAllowed: vi.fn<PeerDevices['setAllowed']>().mockResolvedValue(undefined),
    connect: vi.fn<PeerDevices['connect']>().mockResolvedValue(undefined),
    selectLocal: vi.fn<PeerDevices['selectLocal']>(),
    disconnect: vi.fn<PeerDevices['disconnect']>().mockResolvedValue(undefined),
    revokeDevice: vi.fn<PeerDevices['revokeDevice']>().mockResolvedValue('directory-removed'),
    openCatalog: vi.fn<PeerDevices['openCatalog']>(() => { throw new Error('unexpected catalog'); }),
    watchSession: vi.fn<PeerDevices['watchSession']>(() => () => {}),
  } satisfies PeerDevices;
  function publish(next: Partial<PeerDevicesSnapshot>) {
    snapshot = { ...snapshot, ...next }; listeners.forEach(f => f());
  }
  function activate(control: ControlSurface) {
    publish({ active: surface.activate(control), controlIntent: control.kind, connections: control.kind === 'local' ? [] : [
      { deviceId: control.deviceId, failures: 0, hostKind: 'desktop', health: 'ready' },
    ] });
  }
  return { devices, stop, publish, activate, listeners };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export function panelHarness() {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  return {
    show: (props: RemoteDevicesPanelProps) => act(async () => root.render(<RemoteDevicesPanel {...props} />)),
    showCard: (props: RemoteDevicesCardProps) => act(async () => root.render(<RemoteDevicesCard {...props} />)),
    hide: () => act(async () => root.render(null)),
  };
}

export function card(name: string) {
  const row = [...document.querySelectorAll('article')].find(el => el.querySelector('h3')?.textContent === name);
  if (!row) throw new Error('Missing device card: ' + name);
  return row;
}
export function button(name: string | RegExp, within: ParentNode = document) {
  const el = [...within.querySelectorAll('button')].find(b => {
    const label = b.getAttribute('aria-label') ?? b.textContent ?? '';
    return typeof name === 'string' ? label === name : name.test(label);
  });
  if (!el) throw new Error('Missing button: ' + name);
  return el;
}
export const click = (name: string | RegExp, within?: ParentNode) => act(async () => button(name, within).click());
export const body = () => document.body.textContent ?? '';
