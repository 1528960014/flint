import type { DaemonRpcClient } from '../../rpcClient';
import type { RpcCallOptions } from '../../types/common';

/** Never retain/reflect daemon errors, relay URLs, raw envelopes or arguments. */
const messages = {
  aborted: 'Device request is no longer current.',
  auth: 'Device account authorization is no longer valid.',
  offline: 'Device transport is unavailable.',
  refused: 'The host refused this operation.',
  unsupported: 'This operation is unavailable on this host.',
  protocol: 'The host returned an invalid reply.',
  identity: 'Device identity did not match the selected host.',
  scope: 'A verified device and workspace scope is required.',
  busy: 'Another device operation is in progress.',
  unconfirmed: 'The device setting could not be confirmed.',
  failed: 'Device request failed.',
} as const;

export type PeerErrorKind = keyof typeof messages;
export class PeerError extends Error {
  constructor(readonly kind: PeerErrorKind) {
    super(messages[kind]);
    this.name = 'PeerError';
  }
}

export function record(raw: unknown): Record<string, unknown> | null {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
}
export function requiredId(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim() !== raw) throw new PeerError('scope');
  return raw;
}
export function checkSignal(signal?: AbortSignal): void {
  if (signal?.aborted) throw new PeerError('aborted');
}

function safeFailure(raw: unknown, fromHost = false): PeerError {
  if (raw instanceof PeerError) return raw;
  const rec = record(raw);
  const message = typeof raw === 'string' ? raw : typeof rec?.message === 'string' ? rec.message : '';
  if (rec?.kind === 'ABORTED') return new PeerError('aborted');
  if (/unauthori[sz]ed|token.*(?:invalid|expired|revoked)|not authenticated|signed out|account context changed/i.test(message)) return new PeerError('auth');
  if (rec?.kind === 'METHOD_NOT_FOUND' || /not supported|unsupported|unknown to this .*host version|method not found/i.test(message)) return new PeerError('unsupported');
  if (fromHost || /forbidden|refus|denied|not allowed|incompatible/i.test(message)) return new PeerError('refused');
  if (['DISCONNECTED', 'TIMEOUT'].includes(String(rec?.kind)) ||
      /not connected|disconnect|offline|timed? ?out|network|unreachable|broken pipe|unavailable/i.test(message)) return new PeerError('offline');
  return new PeerError('failed');
}

export type CatalogCommand = 'get_opened_workspaces' | 'list_persisted_sessions_page';
// Receipt IO is peer-only. Neither command belongs to the background CatalogCommand set.
type HostCommand = CatalogCommand | 'peer_mode_ping' | 'peer_control_attach' | 'peer_control_detach'
  | 'load_persisted_session_metadata' | 'save_session_metadata';
const hostCommands: ReadonlySet<HostCommand> = new Set([
  'get_opened_workspaces', 'list_persisted_sessions_page', 'peer_mode_ping', 'peer_control_attach', 'peer_control_detach',
  'load_persisted_session_metadata', 'save_session_metadata',
]);

/** Internal wire boundary. Public SDK and catalog expose named operations, not invoke. */
export function createPeerWire(rpc: Pick<DaemonRpcClient, 'invoke'>) {
  async function call(name: string, args?: Record<string, unknown>, options: RpcCallOptions = {}): Promise<unknown> {
    checkSignal(options.signal);
    try {
      const result = await rpc.invoke<unknown>(name, args, { quiet: true, ...options });
      checkSignal(options.signal);
      return result;
    } catch (error) { throw safeFailure(error); }
  }

  async function host(targetDeviceId: string, command: HostCommand, args: Record<string, unknown>, signal?: AbortSignal) {
    requiredId(targetDeviceId);
    if (!hostCommands.has(command)) throw new PeerError('unsupported');
    const timeoutMs = 15_000;
    const read = command === 'peer_mode_ping' || command === 'get_opened_workspaces' ||
      command === 'list_persisted_sessions_page' || command === 'load_persisted_session_metadata';
    const raw = await call('account_device_rpc', {
      targetDeviceId, commandJson: JSON.stringify({ cmd: 'host_invoke', command, args }), timeoutMs,
    }, { idempotent: read, timeoutMs: timeoutMs + 1_000, signal });
    if (typeof raw !== 'string') throw new PeerError('protocol');
    let envelope;
    try { envelope = record(JSON.parse(raw)); } catch { throw new PeerError('protocol'); }
    if (envelope?.resp === 'error') throw safeFailure(envelope.message, true);
    if (envelope?.resp !== 'host_invoke_result' || typeof envelope.ok !== 'boolean') throw new PeerError('protocol');
    if (!envelope.ok) throw safeFailure(envelope.error, true);
    return envelope.value;
  }
  return { call, host };
}

export type PeerWire = ReturnType<typeof createPeerWire>;
