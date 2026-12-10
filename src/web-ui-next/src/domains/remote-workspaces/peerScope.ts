import { PeerError, requiredId } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { ControlSurface, SurfaceScope } from './peerTypes';

export const localControl = { kind: 'local' } as const;

/** A surface names the controlling host, NOT an SSH execution location. An
 * activation is unique even when we return to the same device (A → B → A). */
export function createPeerSurface() {
  let epoch = 0;
  let lifetime = new AbortController();

  function scope(control: ControlSurface): SurfaceScope {
    const host: ControlSurface = control.kind === 'local' ? localControl
      : { kind: 'peer', deviceId: requiredId(control.deviceId) };
    const surfaceId = host.kind === 'local' ? 'local' : `peer:${host.deviceId}`;
    const activation = ++epoch;
    const { signal } = lifetime;
    return {
      control: host, execution: { kind: 'local' }, surfaceId, epoch: activation, signal,
      assertCurrent() {
        if (signal.aborted || activation !== epoch) throw new PeerError('aborted');
      },
    };
  }

  let current = scope(localControl);
  return {
    get current() { return current; },
    activate(control: ControlSurface) {
      const previous = lifetime;
      lifetime = new AbortController();
      current = scope(control);
      previous.abort();
      return current;
    },
  };
}
