import { sshApi, type SshApi } from '@/daemon-sdk/domains/remote-workspaces/ssh';
import { readConnectionServices, type ConnectionServices } from '@/daemon-sdk/domains/remote-workspaces/serviceEvidence';
import { probeRemotePty } from './probePty';
import type { SshStore, SshStoreSnapshot } from './sshStoreTypes';

export type * from './sshStoreTypes';
type Port = Pick<SshApi, 'listSaved' | 'saveConnection' | 'connect' | 'openWorkspace' | 'readDir' |
  'disconnect' | 'deleteConnection' | 'onTransportChange'> & Partial<Pick<SshApi, 'isConnected'>>;
interface ServiceProbes {
  services?: typeof readConnectionServices;
  pty?: typeof probeRemotePty;
}
type Busy = NonNullable<SshStoreSnapshot['busy']>;
const failure: Record<Busy, string> = {
  pty: '此宿主无法建立已验证的远端 PTY；未回落本机。',
  save: '未能确认已保存的 SSH 配置。', connect: '未能确认 SSH 连接。',
  open: '未能确认此连接上的远端工作区。', verify: '未能读取此连接上的远端目录。',
  disconnect: '未能确认断开连接。', delete: '未能确认删除 SSH 配置。',
};
const catalogError = '未能读取 SSH 连接目录。';
const expired = () => new Error('SSH 操作已失效。');
const initialFiles = { workspace: null, workspaceId: null, rootPath: null,
  fileServiceReady: false, ptyReady: false, forwardingReady: false } as const;
const disconnected = { ...initialFiles, connectionId: null, connected: false } as const;
const initial = (): SshStoreSnapshot => ({ ...disconnected, generation: 0, savedConnections: [],
  catalogStatus: 'idle', busy: null, error: null });

function request(parent?: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, abort, release: () => parent?.removeEventListener('abort', abort) };
}
function current(signal: AbortSignal) { if (signal.aborted) throw expired(); }

/** One external store per serving surface. The snapshot never contains a request config. */
export function createSshStore(api: Port = sshApi, probes: ServiceProbes = api === sshApi
  ? { services: readConnectionServices, pty: probeRemotePty } : {}): SshStore {
  let advertised: ConnectionServices = { ptyReady: false, forwardingReady: false };
  let snapshot = initial();
  const listeners = new Set<() => void>();
  let mutation: ReturnType<typeof request> | undefined;
  let catalog: ReturnType<typeof request> | undefined;
  let mounts = 0;
  let detach: (() => void) | undefined;

  function update(patch: Partial<SshStoreSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach(notify => notify());
  }
  function invalidate() {
    advertised = { ptyReady: false, forwardingReady: false };
    mutation?.abort(); catalog?.abort();
    mutation = catalog = undefined;
    update({ ...initial(), generation: snapshot.generation + 1 });
  }
  function requireActive(connectionId: string) {
    if (!snapshot.connected || !connectionId || snapshot.connectionId !== connectionId) throw expired();
  }
  async function readCatalog(parent?: AbortSignal) {
    if (parent?.aborted) throw expired();
    catalog?.abort();
    const job = request(parent);
    catalog = job;
    update({ catalogStatus: 'loading' });
    try {
      const rows = await api.listSaved(job.signal);
      current(job.signal);
      const lost = snapshot.connectionId !== null && !rows.some(row => row.id === snapshot.connectionId);
      update({ savedConnections: rows, catalogStatus: 'ready', error: null,
        ...(lost ? { ...disconnected, generation: snapshot.generation + 1 } : {}) });
      return rows;
    } catch {
      if (catalog === job) {
        update(job.signal.aborted ? { catalogStatus: 'idle' } : { ...disconnected, generation: snapshot.generation + 1, catalogStatus: 'error', error: catalogError });
      }
      throw job.signal.aborted ? expired() : new Error(catalogError);
    } finally {
      job.release();
      if (catalog === job) catalog = undefined;
    }
  }
  async function run<T>(busy: Busy, parent: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>) {
    if (parent?.aborted) throw expired();
    if (mutation) throw new Error('另一项 SSH 操作正在进行。');
    const job = request(parent);
    mutation = job;
    update({ busy, error: null });
    try {
      current(job.signal);
      const value = await work(job.signal);
      current(job.signal);
      return value;
    } catch {
      if (job.signal.aborted) throw expired();
      update({ error: failure[busy] });
      throw new Error(failure[busy]);
    } finally {
      job.release();
      if (mutation === job) { mutation = undefined; update({ busy: null }); }
    }
  }
  function forgetConnection() {
    advertised = { ptyReady: false, forwardingReady: false };
    update({ ...disconnected, generation: snapshot.generation + 1 });
  }
  function forgetFiles() { update({ ...initialFiles, ...advertised, generation: snapshot.generation + 1 }); }
  function guardProfile(id: string) {
    if (snapshot.savedConnections.some(row => row.id === id && row.hasProxyCommand)) {
      throw new Error('不能更改宿主管理的代理配置。');
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(notify) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    start() {
      if (++mounts === 1) {
        detach = api.onTransportChange(ready => {
          if (!mounts) return;
          invalidate();
          if (ready) void readCatalog().catch(() => {});
          else update({ catalogStatus: 'error', error: catalogError });
        });
        // A surface switch (or StrictMode) can retire this mount in the same
        // commit. Only the surviving activation should dispatch its initial read.
        const generation = snapshot.generation;
        queueMicrotask(() => {
          if (mounts && snapshot.generation === generation && snapshot.catalogStatus === 'idle') {
            void readCatalog().catch(() => {});
          }
        });
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--mounts === 0) { detach?.(); detach = undefined; invalidate(); }
      };
    },
    invalidate,
    async refresh(signal) {
      if (mutation) throw new Error('另一项 SSH 操作正在进行。');
      const { generation, connectionId } = snapshot;
      await readCatalog(signal);
      if (!api.isConnected || !connectionId || snapshot.generation !== generation || mutation) return;
      const stillConnected = await api.isConnected(connectionId, signal).catch(() => false);
      if (!signal?.aborted && snapshot.generation === generation && !mutation && !stillConnected) forgetConnection();
    },
    saveConnection(profile, parent) {
      return run('save', parent, async signal => {
        guardProfile(profile.id);
        if (snapshot.connectionId === profile.id) throw new Error('请先断开此连接。');
        await api.saveConnection(profile, signal);
        current(signal);
        if (!(await readCatalog(signal)).some(row => row.id === profile.id)) throw new Error(failure.save);
      });
    },
    connect(config, parent) {
      return run('connect', parent, async signal => {
        guardProfile(config.id);
        forgetConnection();
        const receipt = await api.connect(config, signal);
        current(signal);
        if (!receipt.success) {
          update({ error: failure.connect });
          return { success: false, error: failure.connect } as const;
        }
        if (!config.id || receipt.connectionId !== config.id) throw new Error(failure.connect);
        const evidence = await probes.services?.(receipt.connectionId, signal);
        current(signal);
        advertised = { ptyReady: evidence?.ptyReady === true, forwardingReady: evidence?.forwardingReady === true };
        update({ connected: true, connectionId: receipt.connectionId, ...advertised });
        return { success: true, connectionId: receipt.connectionId } as const;
      });
    },
    verifyFiles(connectionId, path, parent) {
      return run('verify', parent, async signal => {
        requireActive(connectionId); forgetFiles();
        await api.readDir(connectionId, path, signal);
        current(signal); requireActive(connectionId);
        update({ fileServiceReady: true, rootPath: path });
      });
    },
    openWorkspace(connectionId, path, parent) {
      return run('open', parent, async signal => {
        requireActive(connectionId); forgetFiles();
        // The SDK probes this directory, opens the remote pointer and checks its daemon-issued ID.
        const workspace = await api.openWorkspace(connectionId, path, signal);
        current(signal); requireActive(connectionId);
        if (!workspace.workspaceId?.trim() || workspace.connectionId !== connectionId || workspace.remotePath !== path) {
          throw new Error(failure.open);
        }
        update({ workspace, workspaceId: workspace.workspaceId, rootPath: path, fileServiceReady: true });
        return workspace;
      });
    },
    verifyPty: !probes.pty ? undefined : (connectionId, workspaceId, parent) => run('pty', parent, async signal => {
      requireActive(connectionId);
      const { workspace, generation } = snapshot;
      if (!workspace || workspace.workspaceId !== workspaceId || workspace.connectionId !== connectionId) throw expired();
      update({ ptyReady: false });
      await probes.pty!({ connectionId, workspaceId, rootPath: workspace.remotePath }, signal);
      current(signal); requireActive(connectionId);
      if (snapshot.generation !== generation || snapshot.workspaceId !== workspaceId) throw expired();
      update({ ptyReady: true });
    }),
    disconnect(connectionId, parent) {
      return run('disconnect', parent, async signal => {
        requireActive(connectionId); forgetConnection();
        await api.disconnect(connectionId, signal);
      });
    },
    deleteConnection(connectionId, parent) {
      return run('delete', parent, async signal => {
        if (snapshot.connectionId === connectionId) forgetConnection();
        await api.deleteConnection(connectionId, signal);
        current(signal);
        if ((await readCatalog(signal)).some(row => row.id === connectionId)) throw new Error(failure.delete);
      });
    },
  };
}
