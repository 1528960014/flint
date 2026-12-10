import { sshApi } from '@/daemon-sdk/domains/remote-workspaces/ssh';
import type { PortForwardAdapter, PortForwardTarget } from './PortForwardAccess';

/** Reads address one connection. Only the owning view can grant a live mutation
 * signal, based on the store's connection-matched host service declaration. */
export function controllerPortForwards(owner: PortForwardTarget, liveSignal: () => AbortSignal | undefined): PortForwardAdapter {
  function connection(target: PortForwardTarget) {
    if (!owner.connectionId || target.connectionId !== owner.connectionId ||
        target.workspaceId !== owner.workspaceId || target.scopeKey !== owner.scopeKey) {
      throw new Error('端口请求不属于当前连接。');
    }
    return owner.connectionId;
  }
  function requireLive() {
    const signal = liveSignal();
    if (!signal || signal.aborted) throw new Error('当前连接未确认实时转发能力。');
    return signal;
  }

  return {
    probe: (target, signal) => sshApi.listRemoteListeningPorts(connection(target), signal),
    list: (target, signal) => sshApi.listPortForwards(connection(target), signal),
    async start(target, request) {
      // Pass back the checked host binding, not the requested port or a reachability claim.
      return sshApi.startPortForward({ ...request, connectionId: connection(target) }, requireLive());
    },
    async stop(target, forwardId) {
      // The SDK checks ownership before stopping by globally keyed forwardId.
      await sshApi.stopPortForward(connection(target), forwardId, requireLive());
    },
  };
}
