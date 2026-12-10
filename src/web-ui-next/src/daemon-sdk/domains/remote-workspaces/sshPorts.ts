import type { SshListeningPort, SshPortForward, SshPortForwardRequest } from './sshTypes';
import { array, bool, check, id, optional, port, record, string, uint, unit, type SshWire } from './sshWire';

function host(raw: unknown): string {
  const value = id(raw);
  check(/^(?!-)[\p{L}\p{N}_.-]+$|^\[[\da-f:]+(?:%[\w.-]+)?\]$|^[\da-f]*:[\da-f:.]+(?:%[\w.-]+)?$/iu.test(value));
  return value;
}

function listener(raw: unknown): SshListeningPort {
  const row = record(raw);
  // Never project process command lines (arguments can contain credentials).
  const process = optional(row.process, value => {
    check(typeof value === 'string');
    return /^[\w.+-]+$/u.test(value) ? value : undefined;
  });
  return { port: port(row.port), bindAddress: row.bindAddress === '*' ? '*' : host(row.bindAddress),
    process, pid: optional(row.pid, n => uint(n, 0xffffffff)) };
}

function forward(raw: unknown): SshPortForward {
  const row = record(raw);
  const direction = row.direction;
  check(direction === 'local' || direction === 'remote' || direction === 'dynamic');
  check(row.lastError == null || typeof row.lastError === 'string');
  return { id: id(row.id), connectionId: id(row.connectionId), direction,
    label: optional(row.label, string), localHost: host(row.localHost), localPort: port(row.localPort),
    requestedLocalPort: optional(row.requestedLocalPort, port), remoteHost: host(row.remoteHost),
    remotePort: port(row.remotePort), activeConnections: uint(row.activeConnections, 0xffffffff),
    totalConnections: uint(row.totalConnections), ...(row.lastError ? { lastError: '宿主报告转发错误。' } : {}) };
}

export function createSshPorts(wire: SshWire) {
  async function listPortForwards(connectionId: string, signal?: AbortSignal) {
    const rows = array(await wire('ssh_list_port_forwards', { connectionId: id(connectionId) }, signal)).map(forward);
    check(rows.every(row => row.connectionId === connectionId) && new Set(rows.map(r => r.id)).size === rows.length);
    return rows;
  }
  return {
    async listRemoteListeningPorts(connectionId: string, signal?: AbortSignal) {
      return array(await wire('ssh_list_remote_listening_ports', { connectionId: id(connectionId) }, signal)).map(listener);
    },
    listPortForwards,
    async startPortForward(input: SshPortForwardRequest, signal?: AbortSignal): Promise<SshPortForward> {
      const request = { connectionId: id(input.connectionId), remotePort: port(input.remotePort),
        remoteHost: input.remoteHost === undefined ? '127.0.0.1' : host(input.remoteHost),
        localPort: optional(input.localPort, n => uint(n, 65535)), label: optional(input.label, string),
        exposeOnLan: input.exposeOnLan === undefined ? false : bool(input.exposeOnLan) };
      const row = forward(await wire('ssh_start_port_forward', { request }, signal));
      check(row.connectionId === request.connectionId && row.direction === 'local' &&
        row.remoteHost === request.remoteHost && row.remotePort === request.remotePort &&
        (request.exposeOnLan ? ['0.0.0.0', '::'] : ['127.0.0.1', '::1']).includes(row.localHost));
      // A busy requested port can be replaced, but only with an explicit fallback receipt.
      const moved = request.localPort && request.localPort !== row.localPort;
      check(row.requestedLocalPort === (moved ? request.localPort : undefined));
      // Standalone daemon allocates then releases the port. This is a record, NOT tunnel readiness.
      return row;
    },
    async stopPortForward(connectionId: string, forwardId: string, signal?: AbortSignal) {
      const targetId = id(forwardId);
      // The daemon removes by global forwardId and returns null even for unknown IDs.
      // Confirm current, unambiguous ownership on this surface immediately before the mutation.
      const rows = await listPortForwards(connectionId, signal);
      check(rows.some(row => row.id === targetId && row.connectionId === connectionId && row.direction === 'local'));
      unit(await wire('ssh_stop_port_forward', { forwardId: targetId }, signal));
    },
  };
}
