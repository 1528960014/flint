import {
  defaultRandomBytes,
  openJsonEnvelope,
  sealJsonEnvelope,
  type DeviceIdentity,
  type RandomBytesFn,
} from './crypto.js';
import {
  FlintMobileError,
  MobileAuthError,
  MobileRelayError,
  MobileRpcError,
} from './errors.js';
import {
  DEFAULT_CLOCK_SKEW_SECS,
  buildPairedHostRecord,
  createAuthHelloFrame,
  createPairInitFrame,
  deriveInitialPairSessionKey,
  deriveResumeSessionKey,
  nowUnixSecs,
  parsePairingUri,
  verifyAuthOkFrame,
  verifyPairOkFrame,
} from './pairing.js';
import {
  AdaptiveMobileTransport,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  DEFAULT_INITIAL_BACKOFF_MS,
  DEFAULT_LAN_PROBE_TIMEOUT_MS,
  DEFAULT_MAX_BACKOFF_MS,
  DEFAULT_RELAY_CONNECT_TIMEOUT_MS,
  cancelTimer,
  scheduleTimer,
  type HandshakeContext,
  type TimerHandle,
  type TransportRoute,
  type WebSocketFactory,
} from './transport.js';
import type {
  AnyMobileEventEnvelope,
  AuthErrorFrame,
  AuthOkFrame,
  EncryptedEnvelope,
  JsonRpcErrorResponse,
  JsonRpcEventNotification,
  JsonRpcRequest,
  JsonRpcSuccessResponse,
  MobileAlertDismissParams,
  MobileAlertDismissResult,
  MobileApprovalsListParams,
  MobileApprovalsListResult,
  MobileApprovalsResolveParams,
  MobileApprovalsResolveResult,
  MobileAssistantsListResult,
  MobileChatAbortParams,
  MobileChatAbortResult,
  MobileChatSendParams,
  MobileChatSendResult,
  MobileCockpitOverviewResult,
  MobileConnectionState,
  MobileEventEnvelope,
  MobileEventPayloadMap,
  MobileEventType,
  MobileEventsSyncParams,
  MobileEventsSyncResult,
  MobileHostStatusResult,
  MobileJobActionParams,
  MobileJobActionResult,
  MobileJobDetailParams,
  MobileJobDetailResult,
  MobileRpcMethod,
  MobileRpcMethodMap,
  MobileSessionHistoryParams,
  MobileSessionHistoryResult,
  MobileSessionSubscribeParams,
  MobileSessionSubscribeResult,
  MobileSessionsListParams,
  MobileSessionsListResult,
  MobileWireFrame,
  PairOkFrame,
  PairedHostRecord,
  PairingQrPayload,
  RelayErrorFrame,
  RelayPeerStatusFrame,
} from './types.js';

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30000;

export interface FlintMobileClientOptions {
  identity: DeviceIdentity;
  webSocketFactory?: WebSocketFactory;
  randomBytes?: RandomBytesFn;
  nowSecs?: () => number;
  maxSkewSecs?: number;
  lanProbeTimeoutMs?: number;
  relayConnectTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  autoReconnect?: boolean;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  /** Automatically call mobile.events.sync after reconnect to catch up missed events (default: true) */
  autoSyncOnReconnect?: boolean;
  eventsSyncLimit?: number;
}

export interface SyncCursor {
  epoch: number | null;
  lastSeq: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: TimerHandle;
}

/**
 * High-level encrypted Flint Mobile v1 client.
 * Handles QR pairing, session resume (`auth_hello`/`auth_ok`), LAN->Relay adaptive transport,
 * AES-256-GCM encrypted JSON-RPC 2.0 calls, and ordered event catch-up on reconnect.
 */
export class FlintMobileClient {
  private readonly identity: DeviceIdentity;
  private readonly webSocketFactory?: WebSocketFactory;
  private readonly randomBytes: RandomBytesFn;
  private readonly nowSecs: () => number;
  private readonly maxSkewSecs: number;
  private readonly lanProbeTimeoutMs: number;
  private readonly relayConnectTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly autoSyncOnReconnect: boolean;
  private readonly eventsSyncLimit?: number;
  private transport: AdaptiveMobileTransport | null = null;
  private pairedHost: PairedHostRecord | null = null;
  private sessionKey: Uint8Array | null = null;
  private state: MobileConnectionState = 'disconnected';
  private reqCounter = 0;
  private activeOpSeq = 0;

  private epoch: number | null = null;
  private lastSeq = 0;
  private syncingEvents = false;
  private pendingLiveEvents: AnyMobileEventEnvelope[] = [];
  private seenInboundNonces = new Set<string>();

  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly stateListeners = new Set<(state: MobileConnectionState) => void>();
  private readonly eventListeners = new Set<(envelope: AnyMobileEventEnvelope) => void>();
  private readonly truncatedListeners = new Set<
    (info: { epoch: number; latestSeq: number }) => void
  >();
  private readonly peerStatusListeners = new Set<(status: RelayPeerStatusFrame) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();

  constructor(options: FlintMobileClientOptions) {
    this.identity = options.identity;
    this.webSocketFactory = options.webSocketFactory;
    this.randomBytes = options.randomBytes ?? defaultRandomBytes;
    this.nowSecs = options.nowSecs ?? nowUnixSecs;
    this.maxSkewSecs = options.maxSkewSecs ?? DEFAULT_CLOCK_SKEW_SECS;
    this.lanProbeTimeoutMs = options.lanProbeTimeoutMs ?? DEFAULT_LAN_PROBE_TIMEOUT_MS;
    this.relayConnectTimeoutMs =
      options.relayConnectTimeoutMs ?? DEFAULT_RELAY_CONNECT_TIMEOUT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 0;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.autoSyncOnReconnect = options.autoSyncOnReconnect ?? true;
    this.eventsSyncLimit = options.eventsSyncLimit;
  }

  getState(): MobileConnectionState {
    return this.state;
  }

  getActiveRoute(): TransportRoute | null {
    return this.transport?.getActiveRoute() ?? null;
  }

  getPairedHost(): PairedHostRecord | null {
    return this.pairedHost;
  }

  getSyncCursor(): SyncCursor {
    return { epoch: this.epoch, lastSeq: this.lastSeq };
  }

  setSyncCursor(epoch: number, lastSeq: number): void {
    this.epoch = epoch;
    this.lastSeq = lastSeq;
  }

  onStateChange(listener: (state: MobileConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onEvent(listener: (envelope: AnyMobileEventEnvelope) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  onEventType<E extends MobileEventType>(
    eventType: E,
    listener: (payload: MobileEventPayloadMap[E], envelope: MobileEventEnvelope<E>) => void,
  ): () => void {
    const wrapped = (envelope: AnyMobileEventEnvelope) => {
      if (envelope.event === eventType) {
        const typed = envelope as MobileEventEnvelope<E>;
        listener(typed.payload, typed);
      }
    };
    this.eventListeners.add(wrapped);
    return () => {
      this.eventListeners.delete(wrapped);
    };
  }

  onEventsTruncated(
    listener: (info: { epoch: number; latestSeq: number }) => void,
  ): () => void {
    this.truncatedListeners.add(listener);
    return () => {
      this.truncatedListeners.delete(listener);
    };
  }

  onPeerStatus(listener: (status: RelayPeerStatusFrame) => void): () => void {
    this.peerStatusListeners.add(listener);
    return () => {
      this.peerStatusListeners.delete(listener);
    };
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  /**
   * Pair with a Flint desktop host using a `flint://pair/v1?d=...` QR URI.
   * Performs Ed25519-authenticated `pair_init` -> `pair_ok` and establishes an encrypted session.
   */
  async pair(qrUri: string, clientName: string): Promise<PairedHostRecord> {
    const qr = parsePairingUri(qrUri, {
      checkExpiry: true,
      nowSecs: this.nowSecs(),
    });

    const opSeq = ++this.activeOpSeq;
    this.teardownTransport();
    this.resetSyncState();

    let pairedRecord: PairedHostRecord | null = null;
    const transport = this.createTransport(qr.hostId, qr.endpoints, async (ctx) => {
      pairedRecord = await this.performPairHandshake(ctx, qr, clientName);
    });

    this.transport = transport;

    try {
      await transport.connect({ initialState: 'pairing' });
    } catch (err) {
      if (this.transport === transport) {
        this.teardownTransport();
      } else {
        transport.disconnect();
      }
      throw err;
    }

    if (this.activeOpSeq !== opSeq || this.transport !== transport) {
      transport.disconnect();
      throw new FlintMobileError('disconnected', 'Pairing cancelled by a newer connection operation');
    }

    if (!pairedRecord) {
      this.teardownTransport();
      throw new FlintMobileError('pair_failed', 'Pairing handshake completed without host record');
    }

    this.pairedHost = pairedRecord;
    // Future auto-reconnects must use session resume (`auth_hello` / `auth_ok`), never replay `pair_init`.
    const hostForResume = pairedRecord;
    transport.setHandshakeHook((ctx) => this.performResumeHandshake(ctx, hostForResume));

    return pairedRecord;
  }

  /**
   * Connect (or resume) a previously paired Flint desktop host using `auth_hello` -> `auth_ok`.
   */
  async connect(pairedHost: PairedHostRecord): Promise<TransportRoute> {
    const opSeq = ++this.activeOpSeq;
    const prevHostId = this.pairedHost?.hostId ?? null;
    this.teardownTransport();
    if (prevHostId !== pairedHost.hostId) {
      this.resetSyncState();
    }
    this.pairedHost = {
      ...pairedHost,
      endpoints: {
        lan: [...pairedHost.endpoints.lan],
        relay: pairedHost.endpoints.relay,
      },
    };

    const hostRef = this.pairedHost;
    const transport = this.createTransport(hostRef.hostId, hostRef.endpoints, (ctx) =>
      this.performResumeHandshake(ctx, hostRef),
    );
    this.transport = transport;

    try {
      const route = await transport.connect({ initialState: 'connecting' });
      if (this.activeOpSeq !== opSeq || this.transport !== transport) {
        transport.disconnect();
        throw new FlintMobileError('disconnected', 'Connection cancelled by a newer operation');
      }
      if (this.autoSyncOnReconnect && this.epoch !== null) {
        await this.catchUpEvents();
      }
      return route;
    } catch (err) {
      if (this.transport === transport) {
        this.teardownTransport();
      } else {
        transport.disconnect();
      }
      throw err;
    }
  }

  disconnect(): void {
    this.activeOpSeq++;
    this.teardownTransport();
    this.setState('disconnected');
  }

  /**
   * Send a strongly-typed encrypted JSON-RPC 2.0 request over `mobile/v1`.
   */
  async request<M extends MobileRpcMethod>(
    method: M,
    params?: MobileRpcMethodMap[M]['params'],
    options: { timeoutMs?: number } = {},
  ): Promise<MobileRpcMethodMap[M]['result']> {
    const key = this.sessionKey;
    const transport = this.transport;
    if (!key || !transport || (this.state !== 'connected_lan' && this.state !== 'connected_relay')) {
      throw new FlintMobileError('not_connected', `Cannot call ${method}: client is not connected`);
    }

    const id = `req_${++this.reqCounter}`;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const rpcReq: JsonRpcRequest<M, unknown> = {
      jsonrpc: '2.0',
      id,
      method,
      params: params ?? {},
    };

    const envelope = sealJsonEnvelope(key, rpcReq, { randomBytes: this.randomBytes });

    return new Promise<MobileRpcMethodMap[M]['result']>((resolve, reject) => {
      const timer = scheduleTimer(() => {
        this.pendingRpcs.delete(id);
        reject(new FlintMobileError('rpc_timeout', `RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      try {
        transport.sendFrame(envelope);
      } catch (err) {
        cancelTimer(timer);
        this.pendingRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Sync missed events since `(epoch, lastSeq)` and deliver them in order to subscribers.
   */
  async catchUpEvents(options?: { limit?: number }): Promise<MobileEventsSyncResult> {
    this.syncingEvents = true;
    let syncSucceeded = false;
    try {
      const result = await this.syncEvents({
        afterSeq: this.lastSeq,
        epoch: this.epoch ?? 0,
        limit: options?.limit ?? this.eventsSyncLimit,
      });
      syncSucceeded = true;

      if (this.epoch === null || result.epoch !== this.epoch) {
        this.epoch = result.epoch;
        this.lastSeq = 0;
      }

      if (result.truncated) {
        for (const listener of this.truncatedListeners) {
          listener({ epoch: result.epoch, latestSeq: result.latestSeq });
        }
      }

      const sorted = [...result.events].sort((a, b) => a.seq - b.seq);
      for (const evt of sorted) {
        this.deliverEventNow(evt);
      }

      if (result.latestSeq > this.lastSeq) {
        this.lastSeq = result.latestSeq;
      }

      // Flush live events buffered during sync in strict seq order
      const buffered = this.pendingLiveEvents.splice(0).sort((a, b) => a.seq - b.seq);
      for (const evt of buffered) {
        this.deliverEventNow(evt);
      }

      return result;
    } finally {
      this.syncingEvents = false;
      if (!syncSucceeded) {
        // Drop buffered live events from a failed/aborted sync so they don't leak into a later session
        this.pendingLiveEvents.length = 0;
      } else if (this.pendingLiveEvents.length > 0) {
        const remaining = this.pendingLiveEvents.splice(0).sort((a, b) => a.seq - b.seq);
        for (const evt of remaining) {
          this.deliverEventNow(evt);
        }
      }
    }
  }

  // ============================================================================
  // 14 Strongly-Typed `mobile/v1` RPC Convenience Methods
  // ============================================================================

  async getHostStatus(): Promise<MobileHostStatusResult> {
    const res = await this.request('mobile.host.status');
    this.observeCursorMeta(res.epoch, res.latestSeq);
    return res;
  }

  async syncEvents(params: MobileEventsSyncParams): Promise<MobileEventsSyncResult> {
    return this.request('mobile.events.sync', params);
  }

  async listAssistants(): Promise<MobileAssistantsListResult> {
    return this.request('mobile.assistants.list');
  }

  async listSessions(params: MobileSessionsListParams): Promise<MobileSessionsListResult> {
    return this.request('mobile.sessions.list', params);
  }

  async getSessionHistory(
    params: MobileSessionHistoryParams,
  ): Promise<MobileSessionHistoryResult> {
    return this.request('mobile.session.history', params);
  }

  async sendChat(params: MobileChatSendParams): Promise<MobileChatSendResult> {
    return this.request('mobile.chat.send', params);
  }

  async abortChat(params: MobileChatAbortParams): Promise<MobileChatAbortResult> {
    return this.request('mobile.chat.abort', params);
  }

  async subscribeSession(
    params: MobileSessionSubscribeParams,
  ): Promise<MobileSessionSubscribeResult> {
    const res = await this.request('mobile.session.subscribe', params);
    this.observeCursorMeta(res.epoch, res.latestSeq);
    return res;
  }

  async listApprovals(
    params: MobileApprovalsListParams = {},
  ): Promise<MobileApprovalsListResult> {
    return this.request('mobile.approvals.list', params);
  }

  async resolveApproval(
    params: MobileApprovalsResolveParams,
  ): Promise<MobileApprovalsResolveResult> {
    return this.request('mobile.approvals.resolve', params);
  }

  async getCockpitOverview(): Promise<MobileCockpitOverviewResult> {
    return this.request('mobile.cockpit.overview');
  }

  async getJobDetail(params: MobileJobDetailParams): Promise<MobileJobDetailResult> {
    return this.request('mobile.job.detail', params);
  }

  async jobAction(params: MobileJobActionParams): Promise<MobileJobActionResult> {
    return this.request('mobile.job.action', params);
  }

  async dismissAlert(params: MobileAlertDismissParams): Promise<MobileAlertDismissResult> {
    return this.request('mobile.alert.dismiss', params);
  }

  // ============================================================================
  // Internals
  // ============================================================================

  private setState(next: MobileConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitError(err: Error): void {
    for (const listener of this.errorListeners) {
      listener(err);
    }
  }

  private createTransport(
    hostId: string,
    endpoints: PairedHostRecord['endpoints'],
    handshake: (ctx: HandshakeContext) => Promise<void>,
  ): AdaptiveMobileTransport {
    const transport = new AdaptiveMobileTransport({
      identity: this.identity,
      hostId,
      endpoints,
      webSocketFactory: this.webSocketFactory,
      lanProbeTimeoutMs: this.lanProbeTimeoutMs,
      relayConnectTimeoutMs: this.relayConnectTimeoutMs,
      autoReconnect: this.autoReconnect,
      initialBackoffMs: this.initialBackoffMs,
      maxBackoffMs: this.maxBackoffMs,
      heartbeatIntervalMs: this.heartbeatIntervalMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      handshake,
    });
    transport.onStateChange((state) => {
      if (this.transport !== transport) return;
      this.setState(state);
    });

    transport.onFrame((frame) => {
      if (this.transport !== transport) return;
      this.handleTransportFrame(frame);
    });

    transport.onPeerStatus((status) => {
      if (this.transport !== transport) return;
      for (const listener of this.peerStatusListeners) {
        listener(status);
      }
    });

    transport.onError((err) => {
      if (this.transport !== transport) return;
      this.emitError(err);
    });

    transport.onDisconnected((reason) => {
      if (this.transport !== transport) return;
      this.clearSessionKey();
      this.pendingLiveEvents.length = 0;
      this.rejectAllPendingRpcs(
        new FlintMobileError('disconnected', reason ?? 'Connection closed'),
      );
    });

    transport.onReconnected(() => {
      if (this.transport !== transport) return;
      if (this.autoSyncOnReconnect && this.epoch !== null) {
        this.catchUpEvents().catch((err) => {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        });
      }
    });

    return transport;
  }

  private clearSessionKey(): void {
    if (this.sessionKey) {
      this.sessionKey.fill(0);
      this.sessionKey = null;
    }
    this.seenInboundNonces.clear();
  }

  private resetSyncState(): void {
    this.epoch = null;
    this.lastSeq = 0;
    this.syncingEvents = false;
    this.pendingLiveEvents.length = 0;
  }

  private teardownTransport(): void {
    const old = this.transport;
    this.transport = null;
    this.clearSessionKey();
    this.pendingLiveEvents.length = 0;
    this.syncingEvents = false;
    this.rejectAllPendingRpcs(new FlintMobileError('disconnected', 'Client disconnected'));
    if (old) {
      old.disconnect();
    }
  }
  private rejectAllPendingRpcs(err: Error): void {
    for (const [id, pending] of this.pendingRpcs.entries()) {
      cancelTimer(pending.timer);
      pending.reject(err);
      this.pendingRpcs.delete(id);
    }
  }

  private async performPairHandshake(
    ctx: HandshakeContext,
    qr: PairingQrPayload,
    clientName: string,
  ): Promise<PairedHostRecord> {
    if (ctx.route === 'relay' && !ctx.peerOnline) {
      await ctx.waitForPeerOnline(this.handshakeTimeoutMs);
    }

    const pairInit = createPairInitFrame({
      identity: this.identity,
      qr,
      clientName,
      ts: this.nowSecs(),
    });

    const waitPromise = ctx.waitForFrame(
      (f) => f['t'] === 'pair_ok' || f['t'] === 'auth_error' || f['t'] === 'relay_error',
      this.handshakeTimeoutMs,
    );
    ctx.sendFrame(pairInit);

    const response = await waitPromise;
    if (response['t'] === 'auth_error') {
      const errFrame = response as unknown as AuthErrorFrame;
      throw new MobileAuthError(errFrame.code, errFrame.message);
    }
    if (response['t'] === 'relay_error') {
      const errFrame = response as unknown as RelayErrorFrame;
      throw new MobileRelayError(errFrame.code, errFrame.message);
    }

    const pairOk = response as unknown as PairOkFrame;
    const { hostX25519, sessionSalt } = verifyPairOkFrame(pairOk, {
      expectedHostId: qr.hostId,
      expectedHostX25519: qr.hostX25519,
      clientId: this.identity.deviceId,
      nowSecs: this.nowSecs(),
      maxSkewSecs: this.maxSkewSecs,
    });

    this.clearSessionKey();
    this.sessionKey = deriveInitialPairSessionKey(
      this.identity.x25519SecretKey,
      hostX25519,
      sessionSalt,
    );

    return buildPairedHostRecord(qr, pairOk, this.nowSecs());
  }

  private async performResumeHandshake(
    ctx: HandshakeContext,
    host: PairedHostRecord,
  ): Promise<void> {
    if (ctx.route === 'relay' && !ctx.peerOnline) {
      await ctx.waitForPeerOnline(this.handshakeTimeoutMs);
    }

    const hello = createAuthHelloFrame({
      identity: this.identity,
      hostId: host.hostId,
      ts: this.nowSecs(),
      randomBytes: this.randomBytes,
    });

    const waitPromise = ctx.waitForFrame(
      (f) => f['t'] === 'auth_ok' || f['t'] === 'auth_error' || f['t'] === 'relay_error',
      this.handshakeTimeoutMs,
    );
    ctx.sendFrame(hello.frame);

    const response = await waitPromise;
    if (response['t'] === 'auth_error') {
      const errFrame = response as unknown as AuthErrorFrame;
      throw new MobileAuthError(errFrame.code, errFrame.message);
    }
    if (response['t'] === 'relay_error') {
      const errFrame = response as unknown as RelayErrorFrame;
      throw new MobileRelayError(errFrame.code, errFrame.message);
    }

    const authOk = response as unknown as AuthOkFrame;
    const { hostEphemeralX25519, sessionSalt } = verifyAuthOkFrame(authOk, {
      expectedHostId: host.hostId,
      clientId: this.identity.deviceId,
      expectedClientNonce: hello.frame.clientNonce,
      nowSecs: this.nowSecs(),
      maxSkewSecs: this.maxSkewSecs,
    });

    if (authOk.hostName) {
      host.hostName = authOk.hostName;
    }

    this.clearSessionKey();
    try {
      this.sessionKey = deriveResumeSessionKey(
        hello.ephemeralSecretKey,
        hostEphemeralX25519,
        sessionSalt,
      );
    } finally {
      hello.ephemeralSecretKey.fill(0);
    }
  }

  private handleTransportFrame(frame: MobileWireFrame): void {
    if (frame.t === 'ping') {
      try {
        this.transport?.sendFrame({ t: 'pong', ts: frame.ts });
      } catch {
        // Ignore send failure during close
      }
      return;
    }

    if (frame.t !== 'enc') {
      return;
    }

    const key = this.sessionKey;
    if (!key) return;

    const envelope = frame as EncryptedEnvelope;
    if (typeof envelope.n !== 'string' || typeof envelope.c !== 'string') {
      this.emitError(new FlintMobileError('decrypt_failed', 'Malformed encrypted envelope'));
      return;
    }
    if (this.seenInboundNonces.has(envelope.n)) {
      this.emitError(
        new FlintMobileError('replay_detected', 'Rejected replayed AES-GCM nonce in encrypted frame'),
      );
      return;
    }

    let decoded: unknown;
    try {
      decoded = openJsonEnvelope(key, envelope);
    } catch (err) {
      this.emitError(
        new FlintMobileError(
          'decrypt_failed',
          `Failed to decrypt mobile frame: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }

    // Record nonce only after AEAD authentication succeeds to prevent memory DoS via forged frames.
    if (this.seenInboundNonces.size >= 8192) {
      const oldest = this.seenInboundNonces.values().next().value;
      if (oldest !== undefined) {
        this.seenInboundNonces.delete(oldest);
      }
    }
    this.seenInboundNonces.add(envelope.n);
    if (!decoded || typeof decoded !== 'object') return;
    const msg = decoded as Record<string, unknown>;

    // Server event notification
    if (msg['method'] === 'mobile.event' && msg['params'] && typeof msg['params'] === 'object') {
      const notif = msg as unknown as JsonRpcEventNotification;
      this.handleIncomingEvent(notif.params);
      return;
    }

    // JSON-RPC response
    const id = msg['id'];
    if (typeof id === 'string' || typeof id === 'number') {
      const keyId = String(id);
      const pending = this.pendingRpcs.get(keyId);
      if (!pending) return;
      this.pendingRpcs.delete(keyId);
      cancelTimer(pending.timer);

      if ('error' in msg && msg['error'] && typeof msg['error'] === 'object') {
        const errResp = msg as unknown as JsonRpcErrorResponse;
        pending.reject(
          new MobileRpcError(errResp.error.code, errResp.error.message, errResp.error.data),
        );
      } else {
        const okResp = msg as unknown as JsonRpcSuccessResponse;
        pending.resolve(okResp.result);
      }
    }
  }

  private observeCursorMeta(epoch: number, latestSeq: number): void {
    if (!Number.isFinite(epoch) || !Number.isFinite(latestSeq)) return;
    if (this.epoch === null) {
      this.epoch = epoch;
      this.lastSeq = latestSeq;
    } else if (this.epoch !== epoch) {
      this.epoch = epoch;
      this.lastSeq = latestSeq;
    }
  }

  private handleIncomingEvent(envelope: AnyMobileEventEnvelope): void {
    if (this.syncingEvents) {
      this.pendingLiveEvents.push(envelope);
      return;
    }
    this.deliverEventNow(envelope);
  }

  private deliverEventNow(envelope: AnyMobileEventEnvelope): void {
    if (typeof envelope.seq !== 'number' || typeof envelope.epoch !== 'number') {
      return;
    }
    if (this.epoch === null) {
      this.epoch = envelope.epoch;
    } else if (envelope.epoch !== this.epoch) {
      this.epoch = envelope.epoch;
      this.lastSeq = 0;
    }

    if (envelope.seq <= this.lastSeq) {
      return;
    }

    this.lastSeq = envelope.seq;
    for (const listener of this.eventListeners) {
      listener(envelope);
    }
  }
}
