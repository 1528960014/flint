import { peerApi, type PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { PeerError, requiredId } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import { deviceCatalogTransport } from './deviceCatalogTransport';
import { PeerConnectionManager } from './peerConnectionManager';
import { createPeerSurface, localControl } from './peerScope';
import { watchPeerSession } from './peerSession';
import type { DeviceCatalog, PeerConnectionState, PeerDevice, PeerDevices, PeerDevicesSnapshot } from './peerTypes';

const isHost = (d: PeerDevice) => d.compatible !== false && !['mobile', 'watch'].includes(d.kind?.toLowerCase() ?? '');
const safeError = (cause: unknown) => cause instanceof PeerError ? cause : new PeerError('failed');

/** One controller, one active attachment. Account, presence, command consent
 * and an authenticated relay subscription are intentionally separate facts. */
export function createPeerDevices(api: PeerApi = peerApi): PeerDevices {
  const scopes = createPeerSurface();
  let controlIntent: PeerDevicesSnapshot['controlIntent'] = 'local';
  const blank = (): PeerDevicesSnapshot => ({ active: scopes.current, controlIntent, status: 'idle', allowed: null,
    account: 'unknown', devices: [], connections: [], error: null });
  let snapshot = blank();
  let mounts = 0;
  let ownerId: string | null = null;
  let localId: string | null = null;
  let accountLife = new AbortController();
  let read: AbortController | undefined;
  let desired: string | null = null;
  let waitForPresence: string | null = null;
  let setting = false;
  const blocked = new Set<string>();
  const revoking = new Set<string>();
  const listeners = new Set<() => void>();
  const subscriptions: Array<() => void> = [];
  const catalogs = new Map<DeviceCatalog, string | null>();
  function publish(patch: Partial<PeerDevicesSnapshot>) {
    snapshot = { ...snapshot, ...patch, controlIntent, active: scopes.current };
    listeners.forEach(fn => fn());
  }
  function retireCatalogs(id?: string) {
    for (const [lease, target] of catalogs) if (id === undefined || target === id) lease.dispose();
  }
  function rotate(id?: string) {
    retireCatalogs();
    scopes.activate(id === undefined ? localControl : { kind: 'peer', deviceId: id });
  }
  function checkDevice(id: string) {
    const device = snapshot.devices.find(d => d.deviceId === requiredId(id));
    if (!mounts || !localId || !device || device.local || blocked.has(id) ||
        snapshot.account !== 'signed-in' || !ownerId) throw new PeerError('scope');
    if (!isHost(device)) throw new PeerError('unsupported');
    if (!device.online) throw new PeerError('offline');
    return device;
  }
  function receive(state: PeerConnectionState | null) {
    if (!state || !mounts || state.deviceId !== desired || blocked.has(state.deviceId)) return;
    const { deviceId, health } = state;
    const previous = scopes.current.control;
    if (health === 'ready') {
      try { checkDevice(deviceId); } catch { return; }
      if (previous.kind !== 'peer' || previous.deviceId !== deviceId) rotate(deviceId);
    } else {
      if (previous.kind === 'peer') rotate();
      if (health === 'refused' || health === 'unavailable') retireCatalogs(deviceId);
    }
    publish({ connections: [...snapshot.connections.filter(row => row.deviceId !== deviceId), state] });
  }
  const manager = new PeerConnectionManager(api, receive);
  function releaseLink(returnToController = false) {
    if (returnToController) controlIntent = 'local';
    const id = desired;
    desired = waitForPresence = null;
    rotate();
    publish({ connections: snapshot.connections.filter(row => row.deviceId !== id) });
    return manager.disconnect();
  }
  function reset(account: PeerDevicesSnapshot['account'] = 'unknown') {
    read?.abort(); read = undefined;
    accountLife.abort(); accountLife = new AbortController();
    ownerId = localId = null;
    blocked.clear(); revoking.clear(); setting = false;
    desired = waitForPresence = null;
    rotate();
    void manager.disconnect().catch(() => {});
    publish({ ...blank(), account });
  }
  async function connect(id: string) {
    checkDevice(id);
    if (snapshot.status !== 'ready') throw new PeerError('busy');
    const old = desired;
    controlIntent = 'peer';
    desired = id; waitForPresence = null;
    rotate(); // stop the old surface before the first await
    publish({ connections: snapshot.connections.filter(r => r.deviceId !== old && r.deviceId !== id) });
    await manager.connect(id, localId!);
  }
  function presence(ids: ReadonlySet<string>) {
    if (!mounts || !ownerId) return;
    const devices = snapshot.devices.map(d => ({ ...d, online: d.local || ids.has(d.deviceId) }));
    publish({ devices });
    for (const d of devices) if (!d.online) retireCatalogs(d.deviceId);
    const id = desired;
    if (id && !ids.has(id) && waitForPresence !== id) {
      if (snapshot.connections.find(row => row.deviceId === id)?.health === 'refused') return;
      waitForPresence = id; rotate();
      void manager.disconnect().catch(() => {});
      publish({ connections: [{ deviceId: id, health: 'reconnecting', failures: 0, hostKind: null }] });
    } else if (waitForPresence && ids.has(waitForPresence) && snapshot.status === 'ready') {
      void connect(waitForPresence).catch(() => {});
    }
  }
  async function refresh() {
    if (!mounts) throw new PeerError('aborted');
    read?.abort();
    const task = new AbortController();
    read = task;
    const check = () => { if (task.signal.aborted || !mounts || read !== task) throw new PeerError('aborted'); };
    publish({ status: 'loading', error: null });
    try {
      const identity = await api.identity(task.signal); check();
      if (identity.account !== 'signed-in' || !identity.ownerId) {
        reset(identity.account); publish({ status: 'ready' }); return;
      }
      if (ownerId !== null && identity.ownerId !== ownerId) {
        reset();
        return refresh(); // re-read consent and directory as the new owner
      }
      ownerId = identity.ownerId;
      const [allowed, result] = await Promise.all([
        api.permission(task.signal), api.directory(task.signal),
      ]);
      check();
      if (localId && localId !== result.localId) {
        reset(); return refresh();
      }
      localId = result.localId;
      const devices = result.devices.slice().sort((a, b) =>
        Number(b.local) - Number(a.local) || a.name.localeCompare(b.name) || a.deviceId.localeCompare(b.deviceId));
      publish({ devices, allowed: setting ? snapshot.allowed : allowed, account: 'signed-in', status: 'ready' });
      if (desired && !devices.some(d => d.deviceId === desired && isHost(d))) {
        void releaseLink().catch(() => {});
      } else if (desired) {
        presence(new Set(devices.filter(d => d.online).map(d => d.deviceId)));
      }
    } catch (cause) {
      check(); const error = safeError(cause);
      reset(error.kind === 'auth' ? 'expired' : 'unknown');
      publish({ status: 'error', error: error.message }); throw error;
    } finally { if (read === task) read = undefined; }
  }
  const reload = () => { void refresh().catch(() => {}); };
  function start() {
    if (++mounts === 1) {
      subscriptions.push(api.attachStream(),
        api.events.onStatus(allowed => { if (!setting) publish({ allowed }); }),
        api.events.onPresence(presence),
        api.events.onLogin(login => {
          if (login.expired || !login.loggedIn) { reset(login.expired ? 'expired' : 'signed-out'); publish({ status: 'ready' }); }
          else if (!ownerId || login.ownerId !== ownerId) { reset(); reload(); }
        }),
        api.events.onIdentity(() => { reset(); reload(); }),
        api.onLagged(() => { reset(); reload(); }),
        api.events.onTransportChange(ready => {
          reset(); if (ready) reload(); else publish({ status: 'error', error: '设备传输已断开。' });
        }),
      );
      reload();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--mounts === 0) {
        subscriptions.splice(0).reverse().forEach(off => off());
        controlIntent = 'local'; reset();
      }
    };
  }
  return {
    start, refresh, connect,
    getSnapshot: () => snapshot,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    selectLocal() { void releaseLink(true).catch(() => {}); },
    disconnect(id) {
      if (desired !== requiredId(id)) return Promise.reject(new PeerError('scope'));
      return releaseLink(true);
    },
    async setAllowed(allowed) {
      if (!mounts || snapshot.account !== 'signed-in' || setting || snapshot.status !== 'ready') throw new PeerError('busy');
      const owner = accountLife.signal;
      setting = true; publish({ allowed: null });
      try {
        await api.setAllowed(allowed);
        if (owner.aborted) throw new PeerError('aborted');
        const confirmed = await api.permission(owner);
        if (owner.aborted) throw new PeerError('aborted');
        publish({ allowed: confirmed });
        if (confirmed !== allowed) throw new PeerError('unconfirmed');
      } finally { if (!owner.aborted) setting = false; }
    },
    async revokeDevice(id) {
      requiredId(id);
      if (!mounts || snapshot.account !== 'signed-in' || !snapshot.devices.some(d => d.deviceId === id && !d.local)) throw new PeerError('scope');
      if (revoking.has(id)) throw new PeerError('busy');
      const owner = accountLife.signal;
      blocked.add(id); revoking.add(id); retireCatalogs(id);
      if (desired === id) void releaseLink().catch(() => {});
      publish({ connections: [...snapshot.connections.filter(r => r.deviceId !== id),
        { deviceId: id, health: 'refused', failures: 0, hostKind: null }] });
      try {
        await api.remove(id);
        if (owner.aborted) throw new PeerError('aborted');
        await refresh();
        if (owner.aborted || snapshot.devices.some(d => d.deviceId === id)) throw new PeerError('unconfirmed');
        return 'directory-removed';
      } finally { if (!owner.aborted) revoking.delete(id); }
    },
    openCatalog(control) {
      const target = control.kind === 'peer' ? requiredId(control.deviceId) : null;
      if (!mounts || !localId || snapshot.status !== 'ready') throw new PeerError('scope');
      const scope = scopes.current;
      function check() {
        scope.assertCurrent();
        if (target !== null) checkDevice(target);
      }
      check();
      const lease = deviceCatalogTransport(api, control, localId, scope.signal, check);
      const owned: DeviceCatalog = { listWorkspaces: lease.listWorkspaces, listHistory: lease.listHistory,
        dispose() { catalogs.delete(owned); lease.dispose(); } };
      catalogs.set(owned, target);
      return owned;
    },
    watchSession(sessionId, notify) {
      const scope = scopes.current;
      if (scope.control.kind !== 'peer' || snapshot.connections.find(row => row.deviceId === desired)?.health !== 'ready') {
        throw new PeerError('scope');
      }
      checkDevice(scope.control.deviceId);
      return watchPeerSession(api, scope, sessionId, notify);
    },
  };
}
export const peerDevices = createPeerDevices();
