import { bytesToUtf8 } from './base64url.js';
import { signRelayAuth, type DeviceIdentity } from './crypto.js';
import { FlintMobileError, MobileAuthError, MobileRelayError } from './errors.js';
import type {
  MobileConnectionState,
  MobileEndpoints,
  MobileWireFrame,
  RelayChallengeFrame,
  RelayErrorFrame,
  RelayPeerStatusFrame,
  RelayReadyFrame,
} from './types.js';

export const WS_READY_STATE_CONNECTING = 0;
export const WS_READY_STATE_OPEN = 1;
export const WS_READY_STATE_CLOSING = 2;
export const WS_READY_STATE_CLOSED = 3;

export const DEFAULT_LAN_PROBE_TIMEOUT_MS = 800;
export const DEFAULT_RELAY_CONNECT_TIMEOUT_MS = 5000;
export const DEFAULT_INITIAL_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 5000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 25000;
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10000;
export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketCloseEventLike {
  code?: number;
  reason?: string;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: WebSocketMessageEventLike) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: ((event?: WebSocketCloseEventLike) => void) | null;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

interface GlobalWithWebSocket {
  WebSocket?: new (url: string) => WebSocketLike;
}

export function defaultWebSocketFactory(url: string): WebSocketLike {
  const WsCtor = (globalThis as GlobalWithWebSocket).WebSocket;
  if (typeof WsCtor !== 'function') {
    throw new FlintMobileError(
      'ws_unavailable',
      'globalThis.WebSocket is unavailable; supply a custom webSocketFactory',
    );
  }
  return new WsCtor(url);
}

export type TransportRoute = 'lan' | 'relay';

export interface HandshakeContext {
  route: TransportRoute;
  peerOnline: boolean;
  sendFrame(frame: unknown): void;
  waitForFrame(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs: number,
  ): Promise<Record<string, unknown>>;
  waitForPeerOnline(timeoutMs: number): Promise<void>;
}

export type TransportHandshakeHook = (ctx: HandshakeContext) => Promise<void>;

export interface AdaptiveMobileTransportOptions {
  identity: DeviceIdentity;
  hostId: string;
  endpoints: MobileEndpoints;
  webSocketFactory?: WebSocketFactory;
  /** LAN probe timeout in milliseconds before falling back to Relay (default: 800ms) */
  lanProbeTimeoutMs?: number;
  /** Relay connection & auth timeout in milliseconds (default: 5000ms) */
  relayConnectTimeoutMs?: number;
  /** Whether to automatically reconnect after unexpected disconnects (default: true) */
  autoReconnect?: boolean;
  /** Initial reconnect backoff delay in milliseconds (default: 500ms) */
  initialBackoffMs?: number;
  /** Maximum reconnect backoff delay in milliseconds (default: 5000ms) */
  maxBackoffMs?: number;
  /** Optional client heartbeat ping interval in milliseconds (disabled by default; set >0 to enable) */
  heartbeatIntervalMs?: number;
  /** Time to wait for a pong or inbound frame after sending a ping (default: 10000ms) */
  heartbeatTimeoutMs?: number;
  /** Optional protocol handshake run before transitioning to connected_lan / connected_relay */
  handshake?: TransportHandshakeHook;
}

export function buildRelayClientUrl(
  relayBaseUrl: string,
  clientId: string,
  hostId: string,
): string {
  const sep = relayBaseUrl.includes('?') ? '&' : '?';
  return (
    `${relayBaseUrl}${sep}` +
    `role=client&id=${encodeURIComponent(clientId)}&target=${encodeURIComponent(hostId)}`
  );
}

function decodeWsMessageData(data: unknown): string | null {
  try {
    if (typeof data === 'string') return data;
    if (data instanceof Uint8Array) return bytesToUtf8(data);
    if (data instanceof ArrayBuffer) return bytesToUtf8(new Uint8Array(data));
    if (ArrayBuffer.isView(data)) {
      return bytesToUtf8(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
  } catch {
    return null;
  }
  return null;
}

function parseWireJson(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

interface GlobalWithTimers {
  setTimeout(handler: () => void, timeoutMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export type TimerHandle = unknown;

export function scheduleTimer(handler: () => void, timeoutMs: number): TimerHandle {
  return (globalThis as unknown as GlobalWithTimers).setTimeout(handler, timeoutMs);
}

export function cancelTimer(handle: TimerHandle): void {
  (globalThis as unknown as GlobalWithTimers).clearTimeout(handle);
}

interface PendingFrameWaiter {
  predicate: (frame: Record<string, unknown>) => boolean;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: TimerHandle;
}

interface PendingPeerWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: TimerHandle;
}

/**
 * Dual-mode adaptive transport: probes LAN direct WebSocket first (default 800ms timeout),
 * seamlessly falls back to `flint-relay` with Ed25519 challenge-response authentication,
 * and handles exponential backoff auto-reconnect (500ms -> 5s).
 */
export class AdaptiveMobileTransport {
  private readonly identity: DeviceIdentity;
  private hostId: string;
  private endpoints: MobileEndpoints;
  private readonly wsFactory: WebSocketFactory;
  private readonly lanProbeTimeoutMs: number;
  private readonly relayConnectTimeoutMs: number;
  private autoReconnect: boolean;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private handshakeHook?: TransportHandshakeHook;

  private state: MobileConnectionState = 'disconnected';
  private activeSocket: WebSocketLike | null = null;
  private activeRoute: TransportRoute | null = null;
  private peerOnline = false;
  private disposed = false;
  private manuallyDisconnected = false;
  private reconnectAttempt = 0;
  private reconnectTimer: TimerHandle | null = null;
  private heartbeatTimer: TimerHandle | null = null;
  private heartbeatTimeoutTimer: TimerHandle | null = null;
  private connectingPromise: Promise<TransportRoute> | null = null;
  private hasConnectedOnce = false;
  private connectionGeneration = 0;
  private readonly stateListeners = new Set<(state: MobileConnectionState) => void>();
  private readonly frameListeners = new Set<(frame: MobileWireFrame) => void>();
  private readonly peerStatusListeners = new Set<(status: RelayPeerStatusFrame) => void>();
  private readonly relayErrorListeners = new Set<(error: RelayErrorFrame) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private readonly reconnectListeners = new Set<(route: TransportRoute) => void>();
  private readonly disconnectListeners = new Set<(reason?: string) => void>();
  private frameWaiters: PendingFrameWaiter[] = [];
  private peerOnlineWaiters: PendingPeerWaiter[] = [];
  private activeProbeCleanup: (() => void) | null = null;
  constructor(options: AdaptiveMobileTransportOptions) {
    this.identity = options.identity;
    this.hostId = options.hostId;
    this.endpoints = {
      lan: [...options.endpoints.lan],
      relay: options.endpoints.relay,
    };
    this.wsFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.lanProbeTimeoutMs = options.lanProbeTimeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS;
    this.relayConnectTimeoutMs =
      options.relayConnectTimeoutMs ?? DEFAULT_RELAY_CONNECT_TIMEOUT_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 0;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.handshakeHook = options.handshake;
  }

  getState(): MobileConnectionState {
    return this.state;
  }

  getActiveRoute(): TransportRoute | null {
    return this.activeRoute;
  }

  isPeerOnline(): boolean {
    return this.peerOnline;
  }

  setHandshakeHook(hook: TransportHandshakeHook | undefined): void {
    this.handshakeHook = hook;
  }

  updateTarget(hostId: string, endpoints: MobileEndpoints): void {
    this.hostId = hostId;
    this.endpoints = {
      lan: [...endpoints.lan],
      relay: endpoints.relay,
    };
  }

  onStateChange(listener: (state: MobileConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onFrame(listener: (frame: MobileWireFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onPeerStatus(listener: (status: RelayPeerStatusFrame) => void): () => void {
    this.peerStatusListeners.add(listener);
    return () => {
      this.peerStatusListeners.delete(listener);
    };
  }

  onRelayError(listener: (error: RelayErrorFrame) => void): () => void {
    this.relayErrorListeners.add(listener);
    return () => {
      this.relayErrorListeners.delete(listener);
    };
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  onReconnected(listener: (route: TransportRoute) => void): () => void {
    this.reconnectListeners.add(listener);
    return () => {
      this.reconnectListeners.delete(listener);
    };
  }

  onDisconnected(listener: (reason?: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  async connect(options: { initialState?: 'connecting' | 'pairing' } = {}): Promise<TransportRoute> {
    if (this.connectingPromise) {
      return this.connectingPromise;
    }

    this.disposed = false;
    this.manuallyDisconnected = false;
    this.clearReconnectTimer();

    const initialState = options.initialState ?? 'connecting';
    const attempt = this.performConnectAttempt(initialState, false).finally(() => {
      if (this.connectingPromise === attempt) {
        this.connectingPromise = null;
      }
    });
    this.connectingPromise = attempt;
    return attempt;
  }

  sendFrame(frame: unknown): void {
    const ws = this.activeSocket;
    if (!ws || ws.readyState !== WS_READY_STATE_OPEN) {
      throw new FlintMobileError('not_connected', 'Cannot send frame while transport is not open');
    }
    ws.send(JSON.stringify(frame));
  }

  disconnect(): void {
    this.manuallyDisconnected = true;
    this.disposed = true;
    this.connectionGeneration++;
    this.connectingPromise = null;
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    this.abortActiveProbe();
    this.rejectAllWaiters(new FlintMobileError('disconnected', 'Transport disconnected'));
    this.teardownActiveSocket(1000, 'Client disconnect');
    this.activeRoute = null;
    this.peerOnline = false;
    this.setState('disconnected');
  }

  private abortActiveProbe(): void {
    const cleanup = this.activeProbeCleanup;
    this.activeProbeCleanup = null;
    if (cleanup) {
      cleanup();
    }
  }

  private setState(next: MobileConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      cancelTimer(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer !== null) {
      cancelTimer(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.heartbeatTimeoutTimer !== null) {
      cancelTimer(this.heartbeatTimeoutTimer);
      this.heartbeatTimeoutTimer = null;
    }
  }

  private startHeartbeat(ws: WebSocketLike, generation: number): void {
    this.clearHeartbeatTimers();
    if (this.heartbeatIntervalMs <= 0) return;

    const scheduleNext = () => {
      this.heartbeatTimer = scheduleTimer(() => {
        this.heartbeatTimer = null;
        if (
          this.manuallyDisconnected ||
          this.disposed ||
          generation !== this.connectionGeneration ||
          this.activeSocket !== ws ||
          ws.readyState !== WS_READY_STATE_OPEN
        ) {
          return;
        }
        try {
          ws.send(JSON.stringify({ t: 'ping', ts: Date.now() }));
        } catch {
          this.forceHeartbeatClose(ws, generation);
          return;
        }
        if (this.heartbeatTimeoutTimer === null) {
          this.heartbeatTimeoutTimer = scheduleTimer(() => {
            this.heartbeatTimeoutTimer = null;
            this.forceHeartbeatClose(ws, generation);
          }, this.heartbeatTimeoutMs);
        }
        scheduleNext();
      }, this.heartbeatIntervalMs);
    };
    scheduleNext();
  }

  private forceHeartbeatClose(ws: WebSocketLike, generation: number): void {
    if (generation !== this.connectionGeneration || this.activeSocket !== ws) return;
    this.clearHeartbeatTimers();
    this.activeSocket = null;
    const prevRoute = this.activeRoute;
    this.activeRoute = null;
    this.peerOnline = false;
    this.closeQuietly(ws);

    const reason = `Heartbeat pong timed out after ${this.heartbeatTimeoutMs}ms`;
    this.rejectAllWaiters(new FlintMobileError('heartbeat_timeout', reason));
    if (this.manuallyDisconnected || this.disposed) {
      this.setState('disconnected');
      return;
    }
    const wasConnected =
      this.state === 'connected_lan' || this.state === 'connected_relay';
    this.setState('disconnected');
    if (wasConnected || prevRoute !== null) {
      for (const listener of this.disconnectListeners) {
        listener(reason);
      }
    }
    if (this.autoReconnect && this.hasConnectedOnce && !this.connectingPromise) {
      this.scheduleReconnect();
    }
  }

  private teardownActiveSocket(code?: number, reason?: string): void {
    const ws = this.activeSocket;
    if (!ws) return;
    this.activeSocket = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = () => {};
    ws.onclose = null;
    try {
      if (ws.readyState === WS_READY_STATE_CONNECTING || ws.readyState === WS_READY_STATE_OPEN) {
        ws.close(code, reason);
      }
    } catch {
      // Ignore socket close errors during teardown
    }
  }

  private rejectAllWaiters(err: Error): void {
    const frameWaiters = this.frameWaiters.splice(0);
    for (const w of frameWaiters) {
      cancelTimer(w.timer);
      w.reject(err);
    }
    const peerWaiters = this.peerOnlineWaiters.splice(0);
    for (const w of peerWaiters) {
      cancelTimer(w.timer);
      w.reject(err);
    }
  }

  private async performConnectAttempt(
    initialState: 'connecting' | 'pairing',
    isReconnect: boolean,
  ): Promise<TransportRoute> {
    const generation = ++this.connectionGeneration;
    this.setState(initialState);

    let ws: WebSocketLike | null = null;
    let route: TransportRoute | null = null;
    let peerOnline = true;
    const errors: string[] = [];

    // 1. Try LAN endpoints first (parallel probe bounded by lanProbeTimeoutMs)
    if (this.endpoints.lan.length > 0) {
      try {
        ws = await this.probeLanEndpoints(this.endpoints.lan, this.lanProbeTimeoutMs);
        route = 'lan';
        peerOnline = true;
      } catch (err) {
        errors.push(`LAN: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (this.manuallyDisconnected || generation !== this.connectionGeneration) {
      if (ws) this.closeQuietly(ws);
      throw new FlintMobileError('disconnected', 'Connection cancelled');
    }

    // 2. Fallback to Relay if LAN failed or was not configured
    if (!ws) {
      const relayUrl = this.endpoints.relay;
      if (!relayUrl) {
        this.setState('disconnected');
        throw new FlintMobileError(
          'connect_failed',
          `Failed to connect via LAN and no relay endpoint configured (${errors.join('; ')})`,
        );
      }

      try {
        const relayResult = await this.connectRelay(relayUrl, this.relayConnectTimeoutMs);
        ws = relayResult.socket;
        route = 'relay';
        peerOnline = relayResult.peerOnline;
      } catch (err) {
        this.setState('disconnected');
        if (err instanceof FlintMobileError) {
          throw err;
        }
        throw new FlintMobileError(
          'connect_failed',
          `Relay connection failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (this.manuallyDisconnected || generation !== this.connectionGeneration) {
      this.closeQuietly(ws);
      throw new FlintMobileError('disconnected', 'Connection cancelled');
    }

    this.activeSocket = ws;
    this.activeRoute = route;
    this.peerOnline = peerOnline;
    this.bindSocketHandlers(ws, generation);

    // 3. Run optional protocol handshake (pair_init/pair_ok or auth_hello/auth_ok)
    if (this.handshakeHook) {
      try {
        const ctx: HandshakeContext = {
          route: route!,
          peerOnline: this.peerOnline,
          sendFrame: (frame) => this.sendFrame(frame),
          waitForFrame: (predicate, timeoutMs) => this.waitForFrame(predicate, timeoutMs),
          waitForPeerOnline: (timeoutMs) => this.waitForPeerOnline(timeoutMs),
        };
        await this.handshakeHook(ctx);
      } catch (err) {
        this.rejectAllWaiters(err instanceof Error ? err : new Error(String(err)));
        this.teardownActiveSocket(4001, 'Handshake failed');
        this.activeRoute = null;
        this.peerOnline = false;
        this.setState('disconnected');
        throw err;
      }
    }

    if (this.manuallyDisconnected || generation !== this.connectionGeneration) {
      this.teardownActiveSocket(1000, 'Cancelled');
      this.activeRoute = null;
      this.peerOnline = false;
      throw new FlintMobileError('disconnected', 'Connection cancelled');
    }
    this.reconnectAttempt = 0;
    const connectedState: MobileConnectionState =
      route === 'lan' ? 'connected_lan' : 'connected_relay';
    this.setState(connectedState);
    this.startHeartbeat(ws, generation);

    const wasAlreadyConnectedBefore = this.hasConnectedOnce;
    this.hasConnectedOnce = true;

    if (isReconnect && wasAlreadyConnectedBefore) {
      for (const listener of this.reconnectListeners) {
        listener(route!);
      }
    }

    return route!;
  }

  private bindSocketHandlers(ws: WebSocketLike, generation: number): void {
    ws.onmessage = (event) => {
      if (generation !== this.connectionGeneration || this.activeSocket !== ws) return;
      if (this.heartbeatTimeoutTimer !== null) {
        cancelTimer(this.heartbeatTimeoutTimer);
        this.heartbeatTimeoutTimer = null;
      }
      const text = decodeWsMessageData(event.data);
      if (text === null) return;
      const frame = parseWireJson(text);
      if (!frame) return;
      this.handleIncomingFrame(frame);
    };

    ws.onerror = () => {
      // Most WebSocket implementations fire onclose right after onerror; let onclose drive state transitions.
    };
    ws.onclose = (event) => {
      if (generation !== this.connectionGeneration || this.activeSocket !== ws) return;
      this.clearHeartbeatTimers();
      this.activeSocket = null;
      const prevRoute = this.activeRoute;
      this.activeRoute = null;
      this.peerOnline = false;
      const reason = event?.reason || (event?.code ? `WebSocket closed (${event.code})` : 'WebSocket closed');
      this.rejectAllWaiters(new FlintMobileError('disconnected', reason));

      if (this.manuallyDisconnected || this.disposed) {
        this.setState('disconnected');
        return;
      }

      const wasConnected =
        this.state === 'connected_lan' || this.state === 'connected_relay';
      this.setState('disconnected');
      if (wasConnected || prevRoute !== null) {
        for (const listener of this.disconnectListeners) {
          listener(reason);
        }
      }

      if (this.autoReconnect && this.hasConnectedOnce && !this.connectingPromise) {
        this.scheduleReconnect();
      }
    };
  }

  private handleIncomingFrame(frame: Record<string, unknown>): void {
    const type = frame['t'];

    if (type === 'relay_peer_status') {
      const status = frame as unknown as RelayPeerStatusFrame;
      this.peerOnline = Boolean(status.online);
      if (this.peerOnline && this.peerOnlineWaiters.length > 0) {
        const waiters = this.peerOnlineWaiters.splice(0);
        for (const w of waiters) {
          cancelTimer(w.timer);
          w.resolve();
        }
      }
      for (const listener of this.peerStatusListeners) {
        listener(status);
      }
      return;
    }

    if (type === 'relay_error') {
      const relayErr = frame as unknown as RelayErrorFrame;
      // If any frame waiter matches relay_error (e.g. handshake waiting), let it handle it too
      let consumed = false;
      for (let i = 0; i < this.frameWaiters.length; i++) {
        const waiter = this.frameWaiters[i]!;
        if (waiter.predicate(frame)) {
          this.frameWaiters.splice(i, 1);
          cancelTimer(waiter.timer);
          waiter.resolve(frame);
          consumed = true;
          break;
        }
      }
      for (const listener of this.relayErrorListeners) {
        listener(relayErr);
      }
      if (!consumed) {
        const err = new MobileRelayError(relayErr.code, relayErr.message);
        for (const listener of this.errorListeners) {
          listener(err);
        }
      }
      return;
    }

    // Check handshake / one-shot frame waiters first
    for (let i = 0; i < this.frameWaiters.length; i++) {
      const waiter = this.frameWaiters[i]!;
      if (waiter.predicate(frame)) {
        this.frameWaiters.splice(i, 1);
        cancelTimer(waiter.timer);
        waiter.resolve(frame);
        return;
      }
    }

    // Otherwise emit to general frame listeners
    for (const listener of this.frameListeners) {
      listener(frame as unknown as MobileWireFrame);
    }
  }

  private waitForFrame(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const waiter: PendingFrameWaiter = {
        predicate,
        resolve,
        reject,
        timer: scheduleTimer(() => {
          const idx = this.frameWaiters.indexOf(waiter);
          if (idx !== -1) this.frameWaiters.splice(idx, 1);
          reject(new FlintMobileError('timeout', `Timed out waiting for protocol frame (${timeoutMs}ms)`));
        }, timeoutMs),
      };
      this.frameWaiters.push(waiter);
    });
  }

  private waitForPeerOnline(timeoutMs: number): Promise<void> {
    if (this.peerOnline) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter: PendingPeerWaiter = {
        resolve,
        reject,
        timer: scheduleTimer(() => {
          const idx = this.peerOnlineWaiters.indexOf(waiter);
          if (idx !== -1) this.peerOnlineWaiters.splice(idx, 1);
          reject(new MobileRelayError('host_offline', 'Target host is offline'));
        }, timeoutMs),
      };
      this.peerOnlineWaiters.push(waiter);
    });
  }

  private scheduleReconnect(): void {
    if (
      this.manuallyDisconnected ||
      this.disposed ||
      this.reconnectTimer !== null ||
      this.connectingPromise !== null
    ) {
      return;
    }
    const delay = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * Math.pow(2, this.reconnectAttempt),
    );
    this.reconnectAttempt++;

    this.reconnectTimer = scheduleTimer(() => {
      this.reconnectTimer = null;
      if (this.manuallyDisconnected || this.disposed || this.connectingPromise !== null) return;

      const attempt = this.performConnectAttempt('connecting', true).finally(() => {
        if (this.connectingPromise === attempt) {
          this.connectingPromise = null;
        }
      });
      this.connectingPromise = attempt;

      attempt.catch((err) => {
        if (this.manuallyDisconnected || this.disposed) return;
        const errorObj = err instanceof Error ? err : new Error(String(err));
        for (const listener of this.errorListeners) {
          listener(errorObj);
        }
        // Do not keep hammering if host explicitly rejected credentials/trust
        if (err instanceof MobileAuthError && isFatalAuthError(err.code)) {
          return;
        }
        if (err instanceof MobileRelayError && err.code === 'auth_failed') {
          return;
        }
        if (this.autoReconnect && !this.manuallyDisconnected && !this.disposed) {
          this.scheduleReconnect();
        }
      });
    }, delay);
  }

  private probeLanEndpoints(urls: string[], timeoutMs: number): Promise<WebSocketLike> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let pending = urls.length;
      const sockets: WebSocketLike[] = [];

      const cleanupOthers = (winner?: WebSocketLike) => {
        for (const s of sockets) {
          if (s !== winner) {
            this.closeQuietly(s);
          }
        }
      };

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cancelTimer(timer);
        if (this.activeProbeCleanup === abortProbe) {
          this.activeProbeCleanup = null;
        }
        fn();
      };

      const abortProbe = () => {
        finish(() => {
          cleanupOthers();
          reject(new FlintMobileError('disconnected', 'LAN probe cancelled'));
        });
      };

      const timer = scheduleTimer(() => {
        finish(() => {
          cleanupOthers();
          reject(new FlintMobileError('lan_timeout', `LAN probe timed out after ${timeoutMs}ms`));
        });
      }, timeoutMs);

      this.activeProbeCleanup = abortProbe;

      for (const url of urls) {
        if (settled) break;
        let ws: WebSocketLike;
        try {
          ws = this.wsFactory(url);
        } catch (err) {
          pending--;
          if (pending === 0 && !settled) {
            finish(() => {
              reject(err instanceof Error ? err : new Error(String(err)));
            });
          }
          continue;
        }

        sockets.push(ws);

        const failOne = () => {
          ws.onopen = null;
          ws.onerror = () => {};
          ws.onclose = null;
          pending--;
          if (pending === 0 && !settled) {
            finish(() => {
              cleanupOthers();
              reject(new FlintMobileError('lan_unreachable', 'All LAN endpoints failed to connect'));
            });
          }
        };

        ws.onopen = () => {
          if (settled) {
            this.closeQuietly(ws);
            return;
          }
          finish(() => {
            ws.onopen = null;
            ws.onerror = null;
            ws.onclose = null;
            cleanupOthers(ws);
            resolve(ws);
          });
        };

        ws.onerror = () => {
          failOne();
        };

        ws.onclose = () => {
          failOne();
        };
      }
    });
  }

  private connectRelay(
    relayBaseUrl: string,
    timeoutMs: number,
  ): Promise<{ socket: WebSocketLike; peerOnline: boolean }> {
    const fullUrl = buildRelayClientUrl(relayBaseUrl, this.identity.deviceId, this.hostId);

    return new Promise((resolve, reject) => {
      let settled = false;
      let ws: WebSocketLike;

      try {
        ws = this.wsFactory(fullUrl);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        cancelTimer(timer);
        if (this.activeProbeCleanup === abortRelay) {
          this.activeProbeCleanup = null;
        }
        this.closeQuietly(ws);
        reject(err);
      };

      const abortRelay = () => {
        fail(new FlintMobileError('disconnected', 'Relay connection cancelled'));
      };

      const timer = scheduleTimer(() => {
        fail(new FlintMobileError('relay_timeout', `Relay handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.activeProbeCleanup = abortRelay;
      ws.onerror = () => {
        fail(new FlintMobileError('relay_error', 'Relay WebSocket connection error'));
      };

      ws.onclose = (event) => {
        fail(
          new FlintMobileError(
            'relay_closed',
            `Relay closed before ready (${event?.code ?? 'unknown'})`,
          ),
        );
      };

      ws.onmessage = (event) => {
        if (settled) return;
        const text = decodeWsMessageData(event.data);
        if (text === null) return;
        const frame = parseWireJson(text);
        if (!frame) return;

        const t = frame['t'];
        if (t === 'relay_challenge') {
          const challenge = (frame as unknown as RelayChallengeFrame).challenge;
          if (typeof challenge !== 'string' || challenge.length === 0) {
            fail(new MobileRelayError('bad_request', 'Invalid relay_challenge frame'));
            return;
          }
          try {
            const sig = signRelayAuth(
              {
                role: 'client',
                deviceId: this.identity.deviceId,
                challenge,
              },
              this.identity.ed25519SecretKey,
            );
            ws.send(JSON.stringify({ t: 'relay_auth', sig }));
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        if (t === 'relay_ready') {
          const ready = frame as unknown as RelayReadyFrame;
          settled = true;
          cancelTimer(timer);
          if (this.activeProbeCleanup === abortRelay) {
            this.activeProbeCleanup = null;
          }
          ws.onopen = null;
          ws.onmessage = null;
          ws.onerror = null;
          ws.onclose = null;
          resolve({ socket: ws, peerOnline: Boolean(ready.peerOnline) });
          return;
        }

        if (t === 'relay_error') {
          const relayErr = frame as unknown as RelayErrorFrame;
          fail(new MobileRelayError(relayErr.code, relayErr.message));
        }
      };
    });
  }

  private closeQuietly(ws: WebSocketLike): void {
    ws.onopen = null;
    ws.onmessage = null;
    // Keep a no-op error handler while closing CONNECTING sockets so `ws` / RN
    // does not emit an unhandled `error` event on aborted parallel LAN probes.
    ws.onerror = () => {};
    ws.onclose = null;
    try {
      ws.close();
    } catch {
      // Ignore close error
    }
  }
}

function isFatalAuthError(code: string): boolean {
  return (
    code === 'untrusted_device' ||
    code === 'invalid_token' ||
    code === 'expired_token' ||
    code === 'invalid_signature'
  );
}
