import { daemonEventStream, type DaemonEventStream } from '../../eventStream';
import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';
import { createCatalogReads } from './peerCatalog';
import { createPeerEvents } from './peerEvents';
import { createPeerWire, PeerError, record, requiredId } from './peerWire';

type Stream = Pick<DaemonEventStream, 'attach' | 'listen' | 'onStateChange' | 'onLagged'>;
export interface PeerIdentity {
  account: 'signed-in' | 'signed-out' | 'expired';
  ownerId: string | null;
}
export interface DirectoryDevice {
  deviceId: string;
  name: string;
  kind: string | null;
  local: boolean;
  online: boolean;
  compatible: boolean | null;
}
function flag(value: unknown) {
  if (typeof value !== 'boolean') throw new PeerError('protocol');
  return value;
}
function unit(value: unknown) {
  if (value !== null) throw new PeerError('unconfirmed');
}
function controlAck(value: unknown, field: 'attached' | 'detached') {
  const ack = record(value)?.[field];
  if (ack === false) throw new PeerError('refused');
  if (ack !== true) throw new PeerError('unconfirmed');
}

/** Controller-only identity, directory and subscription RPCs stay local. The
 * three control commands and the catalog reads are explicitly peer-addressed. */
export function createPeerApi(rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc, stream: Stream = daemonEventStream) {
  const wire = createPeerWire(rpc);
  const read = (cmd: string, signal?: AbortSignal) => wire.call(cmd, undefined, { signal, idempotent: true });
  const mutate = (cmd: string, args: Record<string, unknown>) => wire.call(cmd, args, { idempotent: false });
  const controller = (controllerId: string) => ({ controller_device_id: requiredId(controllerId) });
  return {
    events: createPeerEvents(stream),
    attachStream: () => stream.attach(),
    onLagged: (cb: () => void) => stream.onLagged(cb),
    catalog: createCatalogReads(wire),
    async identity(signal?: AbortSignal): Promise<PeerIdentity> {
      const [status, expired] = await Promise.all([read('account_status', signal), read('account_token_expired', signal)]);
      const row = record(status);
      if (flag(expired)) return { account: 'expired', ownerId: null };
      return flag(row?.logged_in)
        ? { account: 'signed-in', ownerId: requiredId(row?.user_id) }
        : { account: 'signed-out', ownerId: null };
    },
    async permission(signal?: AbortSignal) {
      const row = record(await read('remote_connect_status', signal));
      if (!row) throw new PeerError('protocol');
      return row.remote_control_allowed == null ? null : flag(row.remote_control_allowed);
    },
    async directory(signal?: AbortSignal) {
      const localId = requiredId(record(await read('remote_connect_get_device_info', signal))?.device_id);
      // Establish/reuse account routing before asking for the account directory.
      // This is not a control attachment. Never replay it as an idempotent read.
      const presence = await wire.call('account_connect_devices', undefined, { signal, idempotent: false });
      const raw = await read('account_list_devices', signal);
      if (!Array.isArray(presence) || !Array.isArray(raw)) throw new PeerError('protocol');
      const online = new Set(presence.map(item => requiredId(record(item)?.device_id)));
      const seen = new Set<string>();
      const devices = raw.map((item): DirectoryDevice => {
        const row = record(item);
        const deviceId = requiredId(row?.device_id);
        if (!row || seen.has(deviceId)) throw new PeerError('identity');
        seen.add(deviceId);
        const label = [row.device_alias, row.device_name].find(v => typeof v === 'string' && v.trim());
        return { deviceId, name: typeof label === 'string' ? label : deviceId,
          local: deviceId === localId, kind: typeof row.device_kind === 'string' ? row.device_kind : null,
          online: online.has(deviceId) || flag(row.online),
          compatible: row.compatible == null ? null : flag(row.compatible) };
      });
      return { localId, devices };
    },
    async setAllowed(allowed: boolean) {
      unit(await mutate('remote_connect_set_allowed', { request: { allowed } }));
    },
    async remove(id: string) {
      unit(await mutate('account_delete_device', { targetDeviceId: requiredId(id) }));
    },
    async ping(id: string, controllerId: string, signal?: AbortSignal) {
      const row = record(await wire.host(id, 'peer_mode_ping', controller(controllerId), signal));
      if (row?.ok !== true || row.peer !== true) throw new PeerError('protocol');
      if (row.device_id !== id) throw new PeerError('identity');
      const hostKind: 'desktop' | 'cli' | null = row.host_type === 'desktop' || row.host_type === 'cli' ? row.host_type : null;
      return { hostKind, workspaceIds: record(row.capabilities)?.workspace_id_references_v1 === true, uiReady: row.host_ui_ready === undefined || flag(row.host_ui_ready),
        callerAttached: row.caller_attached === undefined ? null : flag(row.caller_attached) };
    },
    async attach(id: string, controllerId: string) {
      controlAck(await wire.host(id, 'peer_control_attach', controller(controllerId)), 'attached');
    },
    async detach(id: string, controllerId: string) {
      controlAck(await wire.host(id, 'peer_control_detach', controller(controllerId)), 'detached');
    },
    async subscribe(id: string, sessionId: string) {
      return requiredId(await mutate('account_subscribe_session', {
        request: { target_device_id: requiredId(id), session_id: requiredId(sessionId) },
      }));
    },
    async unsubscribe(subscriptionId: string) {
      unit(await mutate('account_unsubscribe_session', { request: { subscription_id: requiredId(subscriptionId) } }));
    },
  };
}

export type PeerApi = ReturnType<typeof createPeerApi>;
export const peerApi = createPeerApi();
