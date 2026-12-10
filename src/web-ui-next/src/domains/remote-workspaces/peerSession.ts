import type { PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { PeerError, requiredId } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { PeerSessionState, SurfaceScope } from './peerTypes';

/** Standalone can emit ready BEFORE account_subscribe_session resolves, even
 * offline. Match generation, peer tag, session ID, subscription ID AND live. */
export function watchPeerSession(
  api: Pick<PeerApi, 'subscribe' | 'unsubscribe' | 'events'>,
  scope: SurfaceScope, sessionId: string, notify: (state: PeerSessionState) => void,
): () => void {
  scope.assertCurrent();
  requiredId(sessionId);
  if (scope.control.kind !== 'peer') throw new PeerError('scope');
  const deviceId = scope.control.deviceId;
  let released = false;
  let subscriptionId: string | null = null;
  let state: PeerSessionState = 'pending';
  const early = new Map<string, PeerSessionState>();
  const cleanup: Array<() => void> = [];
  const releaseHost = (id: string) => { void api.unsubscribe(id).catch(() => {}); };
  function release() {
    if (released) return;
    released = true;
    early.clear();
    scope.signal.removeEventListener('abort', release);
    cleanup.splice(0).forEach(off => off());
    if (subscriptionId) releaseHost(subscriptionId);
  }
  function accept(id: string, value: PeerSessionState) {
    if (released || scope.signal.aborted) return;
    if (subscriptionId === null) {
      // Bound pre-ACK hints; unrelated subscriptions never affect readiness.
      if (early.size >= 16 && !early.has(id)) return;
      early.set(id, value);
    } else if (id === subscriptionId && value !== state) {
      state = value;
      notify(value);
    }
  }
  scope.signal.addEventListener('abort', release, { once: true });
  try {
    cleanup.push(api.events.onReady(event => {
      if (event.sessionId !== sessionId || event.live === null ||
          (event.sourceDeviceId !== deviceId && !(event.sourceDeviceId === null && !event.live))) return;
      accept(event.subscriptionId, event.live ? 'live' : 'unavailable');
    }));
    cleanup.push(api.events.onSyncError(event => {
      if (event.deviceId === deviceId && event.sessionId === sessionId) {
        accept(event.subscriptionId, event.retrying ? 'reconnecting' : 'unavailable');
      }
    }));
    notify('pending');
    void api.subscribe(deviceId, sessionId).then(id => {
      if (released || scope.signal.aborted) { releaseHost(id); return; }
      subscriptionId = id;
      const hint = early.get(id);
      early.clear();
      if (hint) accept(id, hint);
    }).catch(() => {
      if (!released) { release(); notify('unavailable'); }
    });
    return release;
  } catch (e) { release(); throw e; }
}
