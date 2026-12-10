import type { DaemonEventStream } from '../../eventStream';
import { record } from './peerWire';

// relay_bridge.rs tags every peer DeviceEvent, even if it borrows a controller topic.
const SOURCE = '__openbitfunSourceDeviceId';
export interface PeerReadyEvent {
  readonly sessionId: string;
  readonly subscriptionId: string;
  readonly sourceDeviceId: string | null;
  /** Absent for history-page completion. It must never promote a session to live. */
  readonly live: boolean | null;
}
interface PeerSyncErrorEvent {
  readonly sessionId: string;
  readonly subscriptionId: string;
  readonly deviceId: string;
  readonly retrying: boolean;
}

export function createPeerEvents(stream: Pick<DaemonEventStream, 'listen' | 'onStateChange'>) {
  function listenLocal(name: string, f: (row: Record<string, unknown>) => void) {
    return stream.listen(name, raw => {
      const row = record(raw);
      if (row && !(SOURCE in row)) f(row);
    });
  }
  return {
    onStatus(notify: (allowed: boolean) => void) {
      return listenLocal('remote-connect://status-changed', row => {
        if (typeof row.remote_control_allowed === 'boolean') notify(row.remote_control_allowed);
      });
    },
    onPresence(notify: (onlineIds: ReadonlySet<string>) => void) {
      return listenLocal('account://device-presence', row => {
        if (!Array.isArray(row.devices)) return;
        const ids = new Set<string>();
        for (const item of row.devices) {
          const id = record(item)?.device_id;
          if (typeof id !== 'string' || !id.trim()) return;
          ids.add(id);
        }
        notify(ids);
      });
    },
    onIdentity(notify: () => void) {
      return stream.listen('account-identity-changed', raw => {
        if (!(SOURCE in (record(raw) ?? {}))) notify();
      });
    },
    onLogin(notify: (login: { loggedIn: boolean; expired: boolean; ownerId?: string }) => void) {
      return listenLocal('account://login-state', row => {
        if (typeof row.logged_in === 'boolean') notify({ loggedIn: row.logged_in, expired: row.reason === 'session_expired',
          ownerId: typeof row.user_id === 'string' ? row.user_id : undefined });
      });
    },
    onReady(notify: (event: PeerReadyEvent) => void) {
      return stream.listen('relay://session-ready', raw => {
        const row = record(raw);
        if (!row || typeof row.sessionId !== 'string' || !row.sessionId ||
          typeof row.subscriptionId !== 'string' || !row.subscriptionId) return;
        const source = row[SOURCE];
        if (SOURCE in row && (typeof source !== 'string' || !source.trim())) return;
        notify({ sessionId: row.sessionId, subscriptionId: row.subscriptionId,
          sourceDeviceId: typeof source === 'string' ? source : null,
          live: typeof row.live === 'boolean' ? row.live : null });
      });
    },
    onSyncError(notify: (event: PeerSyncErrorEvent) => void) {
      return listenLocal('account://session-sync-error', row => {
        if (typeof row.targetDeviceId !== 'string' || typeof row.subscriptionId !== 'string' ||
            typeof row.sessionId !== 'string') return;
        notify({ sessionId: row.sessionId, subscriptionId: row.subscriptionId,
          deviceId: row.targetDeviceId, retrying: row.retrying === true });
      });
    },
    onTransportChange(notify: (ready: boolean) => void) {
      return stream.onStateChange(state => notify(state === 'ready'));
    },
  };
}
