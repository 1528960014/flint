import { daemonEventStream, type DaemonEventStream } from '../../eventStream';
import { daemonRpc, type DaemonRpcClient } from '../../rpcClient';

// Wire contract: daemon-rpc/remote_spark_voice.rs and RemoteConnectService::start.
// The official live receipt and the standalone offline receipt use the same DTO.
export const pairingMethods = ['openbitfun_server', 'lan', 'bot_telegram', 'bot_feishu', 'bot_weixin'] as const;
export type PairingMethod = typeof pairingMethods[number];
export type RelayMethod = Extract<PairingMethod, 'lan' | 'openbitfun_server'>;
export type StopScope = RelayMethod | 'all';
export type PairingChange = 'status' | 'identity' | 'offline' | 'ready';
export interface PairingReceipt {
  method: PairingMethod;
  state: 'idle' | 'waiting_for_scan' | 'handshaking' | 'verifying' | 'connected' | 'disconnected' | 'failed';
  qrData: string | null;
  qrSvg: string | null;
  qrUrl: string | null;
  botCode: string | null;
  botLink: string | null;
  /** Absolute Unix milliseconds, only when the host supplies a deadline. */
  expiresAtMs?: number;
}
export interface PairingRoute {
  method: RelayMethod;
  connected: boolean;
  url: string | null;
  clientCount: number;
}
export interface PairingStatus {
  allowed: boolean | null;
  tokenExpired: boolean;
  scopedStop: boolean;
  relayConnected: boolean;
  activeMethod: PairingMethod | null;
  routes: PairingRoute[];
  bot: string | null;
}
export interface PairingApi {
  methods(signal: AbortSignal): Promise<PairingMethod[]>;
  status(signal: AbortSignal): Promise<PairingStatus>;
  start(method: PairingMethod, signal: AbortSignal): Promise<PairingReceipt>;
  stop(scope: StopScope, signal: AbortSignal): Promise<void>;
  onChange(listener: (kind: PairingChange) => void): () => void;
}

export function isRelayMethod(value: unknown): value is RelayMethod {
  return value === 'lan' || value === 'openbitfun_server';
}

function isMethod(value: unknown): value is PairingMethod {
  return pairingMethods.some(method => method === value);
}
function invalid(): never { throw new TypeError('Invalid remote pairing response'); }
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : invalid();
}
function nullableString(value: unknown): string | null {
  return value === null || typeof value === 'string' ? value : invalid();
}
function bool(value: unknown): boolean { return typeof value === 'boolean' ? value : invalid(); }
function receiptExpiry(raw: Record<string, unknown>): number | undefined {
  // Legacy receipts omit expiry. Never infer it from a QR payload or bot link.
  // Reject malformed explicit deadlines rather than granting a new local TTL.
  let end: number | undefined;
  if (raw.expires_at_ms != null) {
    const ms = raw.expires_at_ms;
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms)) return invalid();
    end = ms;
  }
  const at = raw.expires_at;
  if (at != null) {
    let ms: number;
    if (typeof at === 'number') {
      // Epoch seconds through 9999-12-31; a modern millisecond timestamp
      // must not be multiplied into a later deadline.
      ms = at > 253_402_300_799 ? at : at * 1000;
    } else if (typeof at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(at)) {
      ms = Date.parse(at);
    } else return invalid();
    if (!Number.isSafeInteger(ms)) return invalid();
    end = end === undefined ? ms : Math.min(end, ms);
  }
  return end;
}
function taggedMethod(value: unknown): PairingMethod {
  if (value && typeof value === 'object' && 'lan' in value) {
    nullableString(record(value.lan).ip);
    return 'lan';
  }
  return value !== 'lan' && isMethod(value) ? value : invalid();
}
function receipt(value: unknown, expected: PairingMethod): PairingReceipt {
  const raw = record(value);
  const method = taggedMethod(raw.method);
  if (method !== expected) return invalid();
  const state = raw.pairing_state;
  const failed = state && typeof state === 'object' && 'failed' in state;
  if (!failed && state !== 'idle' && state !== 'waiting_for_scan' && state !== 'handshaking'
    && state !== 'verifying' && state !== 'connected' && state !== 'disconnected') return invalid();
  // In particular, do not forward failed.reason (it can contain the invitation).
  const expiresAtMs = receiptExpiry(raw);
  return { ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    method, state: failed ? 'failed' : state, qrData: nullableString(raw.qr_data),
    qrSvg: nullableString(raw.qr_svg), qrUrl: nullableString(raw.qr_url),
    botCode: nullableString(raw.bot_pairing_code), botLink: nullableString(raw.bot_link) };
}
function route(raw: Record<string, unknown>, method: RelayMethod): PairingRoute {
  if (!Array.isArray(raw.clients)) return invalid();
  const ids = raw.clients.map(item => {
    const { id } = record(item);
    return typeof id === 'string' && id.trim() ? id : invalid();
  });
  return { method, connected: bool(raw.relay_connected), url: nullableString(raw.relay_url),
    clientCount: new Set(ids).size };
}
function status(value: unknown, expired: unknown): PairingStatus {
  const raw = record(value);
  const activeMethod = raw.active_method === null ? null : taggedMethod(raw.active_method);
  const routes: PairingRoute[] = [];
  // Omitted (old host) is different from [] (no routes). Never borrow clients
  // or connectivity from the aggregate if a scoped list is present.
  if (raw.connections !== undefined) {
    if (!Array.isArray(raw.connections)) return invalid();
    for (const entry of raw.connections) {
      const item = record(entry);
      if (!isRelayMethod(item.method) || routes.some(r => r.method === item.method)) return invalid();
      routes.push(route(item, item.method));
    }
  } else if (isRelayMethod(activeMethod)) {
    routes.push(route(raw, activeMethod));
  }
  return { allowed: raw.remote_control_allowed == null ? null : bool(raw.remote_control_allowed),
    tokenExpired: bool(expired), scopedStop: raw.connections !== undefined,
    relayConnected: bool(raw.relay_connected), activeMethod, routes, bot: nullableString(raw.bot_connected) };
}

export function createPairingApi(
  rpc: Pick<DaemonRpcClient, 'invoke'> = daemonRpc,
  events: Pick<DaemonEventStream, 'attach' | 'listen' | 'onLagged' | 'onStateChange'> = daemonEventStream,
): PairingApi {
  async function call(command: string, signal: AbortSignal, idempotent: boolean, args?: Record<string, unknown>) {
    try {
      return await rpc.invoke<unknown>(command, args, { signal, idempotent, quiet: true });
    } catch {
      // Transport errors (including error.data/cause) may echo pairing material.
      throw new Error('Remote pairing request unavailable');
    }
  }
  return {
    async methods(signal) {
      const raw = await call('remote_connect_get_methods', signal, true);
      if (!Array.isArray(raw)) return invalid();
      return pairingMethods.filter(id => raw.some(item => item?.id === id && item.available === true));
    },
    async status(signal) {
      const [raw, expired] = await Promise.all([
        call('remote_connect_status', signal, true), call('account_token_expired', signal, true),
      ]);
      return status(raw, expired);
    },
    async start(method, signal) {
      if (!isMethod(method)) return invalid();
      return receipt(await call('remote_connect_start', signal, false, { request: { method, lan_ip: null } }), method);
    },
    async stop(scope, signal) {
      // Rust's catch-all arm clears ALL routes even for an unknown method.
      // Only a separately confirmed stop-all may omit the request.
      if (scope !== 'all' && !isRelayMethod(scope)) return invalid();
      const ack = await call('remote_connect_stop', signal, false,
        scope === 'all' ? undefined : { request: { method: scope } });
      if (ack !== null) return invalid();
    },
    onChange(listener) {
      const release = events.attach();
      const off = [
        events.listen('remote-connect://status-changed', () => listener('status')),
        events.listen('account://device-presence', () => listener('status')),
        events.listen('account://login-state', () => listener('identity')),
        events.listen('account-identity-changed', () => listener('identity')),
        events.onLagged(() => listener('identity')), // a sign-out may have been missed
        events.onStateChange(state => listener(state === 'ready' ? 'ready' : 'offline')),
      ];
      return () => { off.forEach(unlisten => unlisten()); release(); };
    },
  };
}

export const pairingApi = createPairingApi();
