import { describe, expect, it } from 'vitest';
import { createPeerSurface } from './peerSurface';
import { bindWorkspaceScope } from './workspaceScope';
import type { PeerCatalogWorkspace } from './peerTypes';

const onA: PeerCatalogWorkspace = {
  workspaceId: 'workspace', name: 'project', rootPath: '/same/path',
  surface: { control: { kind: 'peer', deviceId: 'A' }, execution: { kind: 'ssh', connectionId: 'ssh-same' } },
};
describe('scope handed to the workbench', () => {
  it('cannot apply another device’s SSH execution target with an identical workspace ID and path', () => {
    const surface = createPeerSurface();
    expect(() => bindWorkspaceScope(surface.current, onA)).toThrow();
    const a = surface.activate({ kind: 'peer', deviceId: 'A' });
    const bound = bindWorkspaceScope(a, onA);
    expect(bound.control).toEqual(onA.surface.control);
    expect(bound.execution).toEqual(onA.surface.execution);
    expect(a.execution).toEqual({ kind: 'local' }); // no mutation of the connection-wide attachment
    const b = surface.activate({ kind: 'peer', deviceId: 'B' });
    expect(() => bindWorkspaceScope(b, onA)).toThrow();
    const secondA = surface.activate({ kind: 'peer', deviceId: 'A' });
    expect(secondA.surfaceId).toBe(a.surfaceId);
    expect(secondA.epoch).toBeGreaterThan(a.epoch);
    expect(bound.signal.aborted).toBe(true);
    expect(() => bound.assertCurrent()).toThrow();
  });
});
