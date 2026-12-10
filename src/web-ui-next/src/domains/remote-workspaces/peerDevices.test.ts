import { describe, expect, it, vi } from 'vitest';
import { createPeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { createPeerDevices } from './peerDevices';
import { DaemonEventStream } from '@/daemon-sdk/eventStream';
import type { DesktopHostBridge } from '@/daemon-sdk/types/common';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';

function fixture() {
  const handlers = new Map<string, (value: unknown) => void>();
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected bridge operation'); };
  const transport: DesktopHostBridge['transport'] = {
    invoke: unexpected, emit: unexpected, emitTo: unexpected,
    listen(name, fn) { handlers.set(name, fn); return () => { handlers.delete(name); }; },
  };
  const stream = new DaemonEventStream({ getBridge: () => ({ transport } as DesktopHostBridge) });
  const ids = new Set(['self', 'A', 'B']);
  let allow = true, honorSetting = true, signedIn = true, finishDelete!: () => void;
  const hosts: Array<[string, string]> = [];
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case 'account_status': return { logged_in: signedIn, user_id: 'owner' };
      case 'account_token_expired': return false;
      case 'remote_connect_status': return { remote_control_allowed: allow };
      case 'remote_connect_get_device_info': return { device_id: 'self' };
      case 'account_connect_devices': return [...ids].map(device_id => ({ device_id }));
      case 'account_list_devices': return [...ids].map(id => ({ device_id: id, device_name: id, online: true }));
      case 'remote_connect_set_allowed': if (honorSetting) allow = (args?.request as { allowed: boolean }).allowed; return null;
      case 'account_device_rpc': {
        const { command: op } = JSON.parse(String(args?.commandJson)) as { command: string };
        const id = String(args?.targetDeviceId);
        hosts.push([id, op]);
        const value = op === 'peer_mode_ping' ? { peer: true, ok: true, device_id: id, host_type: 'desktop', host_ui_ready: true }
          : op === 'peer_control_attach' ? { attached: true } : op === 'peer_control_detach' ? { detached: true }
          : op === 'get_opened_workspaces' ? [{ id: 'shared', rootPath: '/project', connectionId: 'ssh', name: 'project' }]
          : null;
        return JSON.stringify({ resp: 'host_invoke_result', ok: true, value });
      }
      case 'account_delete_device': return new Promise(done => { finishDelete = () => {
        ids.delete(String(args?.targetDeviceId)); done(null);
      }; });
      case 'account_subscribe_session': return 'subscription';
      case 'account_unsubscribe_session': return null;
      default: throw new Error('Unexpected test command: ' + command);
    }
  });
  const api = createPeerApi({ invoke: invoke as DaemonRpcClient['invoke'] }, stream);
  const store = createPeerDevices(api);
  return { store, hosts, invoke, handlers, finishDelete: () => finishDelete(),
    noConsentChange: () => { honorSetting = false; }, logout: () => {
      signedIn = false; handlers.get('account://login-state')?.({ logged_in: false });
    } };
}

describe('device control lifecycle', () => {
  it('keeps the background catalog addressed to B without attaching it, even with identical SSH paths', async () => {
    const { store, hosts } = fixture(), release = store.start();
    try {
      await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'));
      expect(hosts).toEqual([]);
      const b = store.openCatalog({ kind: 'peer', deviceId: 'B' });
      const workspaces = await b.listWorkspaces();
      expect(workspaces[0]?.surface).toEqual({ control: { kind: 'peer', deviceId: 'B' },
        execution: { kind: 'ssh', connectionId: 'ssh', sshHost: undefined } });
      expect(hosts).toEqual([['B', 'peer_mode_ping'], ['B', 'get_opened_workspaces']]);
      await store.connect('A');
      expect(store.getSnapshot().active.control).toEqual({ kind: 'peer', deviceId: 'A' });
      await expect(b.listHistory('shared')).rejects.toThrow();
    } finally { release(); }
  });

  it('invalidates local control, live subscriptions and directory leases BEFORE waiting for remote revocation', async () => {
    const { store, finishDelete, handlers, invoke } = fixture(), release = store.start();
    try {
      await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'));
      await store.connect('A');
      const active = store.getSnapshot().active;
      const catalog = store.openCatalog(active.control);
      const states = vi.fn();
      store.watchSession('s', states);
      await Promise.resolve(); await Promise.resolve();
      const event = { subscriptionId: 'subscription', sessionId: 's', __openbitfunSourceDeviceId: 'A', live: true };
      handlers.get('relay://session-ready')?.(event);
      await vi.waitFor(() => expect(states).toHaveBeenCalledWith('live'));
      const pending = store.revokeDevice('A');
      expect(active.signal.aborted).toBe(true);
      expect(store.getSnapshot().active.control.kind).toBe('local');
      expect(() => store.watchSession('s', vi.fn())).toThrow();
      await expect(catalog.listWorkspaces()).rejects.toThrow();
      expect(invoke.mock.calls.some(([cmd]) => cmd === 'account_unsubscribe_session')).toBe(true);
      finishDelete();
      await expect(pending).resolves.toBe('directory-removed');
      expect(store.getSnapshot().devices.some(d => d.deviceId === 'A')).toBe(false);
    } finally { release(); }
    expect(handlers.size).toBe(0);
  });

  it('rejects an unconfirmed permission write and tears down a signed-out or expired identity', async () => {
    const { store, noConsentChange, logout } = fixture(), release = store.start();
    try {
      await vi.waitFor(() => expect(store.getSnapshot().status).toBe('ready'));
      noConsentChange();
      await expect(store.setAllowed(false)).rejects.toMatchObject({ kind: 'unconfirmed' });
      expect(store.getSnapshot().allowed).toBe(true);
      await store.connect('A'); const scope = store.getSnapshot().active;
      logout();
      expect(scope.signal.aborted).toBe(true);
      expect(store.getSnapshot()).toMatchObject({ account: 'signed-out', devices: [], connections: [] });
      await expect(store.connect('A')).rejects.toThrow();
    } finally { release(); }
  });
});
