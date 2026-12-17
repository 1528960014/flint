import { randomBytes as nodeRandomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  FlintMobileClient,
  MobileAuthError,
  MobileRelayError,
  MobileRpcError,
  buildPairingUri,
  bytesToBase64Url,
  bytesToHex,
  createAuthOkFrame,
  createPairOkFrame,
  deriveInitialPairSessionKey,
  deriveResumeSessionKey,
  generateDeviceIdentity,
  nowUnixSecs,
  openJsonEnvelope,
  sealJsonEnvelope,
  signRelayAuth,
  verifyAuthHelloFrame,
  verifyPairInitFrame,
  verifyRelayAuth,
  type AnyMobileEventEnvelope,
  type AuthHelloFrame,
  type DeviceIdentity,
  type EncryptedEnvelope,
  type JsonRpcRequest,
  type MobileConnectionState,
  type MobileEventEnvelope,
  type PairInitFrame,
  type PairingQrPayload,
  type WebSocketFactory,
  type WebSocketLike,
} from '../src/index.js';

function createWsFactory(): WebSocketFactory {
  return (url: string): WebSocketLike => {
    const ws = new WebSocket(url);
    const wrapper: WebSocketLike = {
      get readyState() {
        return ws.readyState;
      },
      send(data: string) {
        ws.send(data);
      },
      close(code?: number, reason?: string) {
        ws.close(code, reason);
      },
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
    };
    ws.on('open', () => wrapper.onopen?.());
    ws.on('message', (data) => {
      const str = typeof data === 'string' ? data : data.toString('utf8');
      wrapper.onmessage?.({ data: str });
    });
    ws.on('error', (err) => wrapper.onerror?.(err));
    ws.on('close', (code, reason) =>
      wrapper.onclose?.({ code, reason: reason.toString('utf8') }),
    );
    return wrapper;
  };
}

interface MockHostOptions {
  hostIdentity: DeviceIdentity;
  hostName: string;
  pairToken: string;
  tokenExpiresAt: number;
  epoch?: number;
  tamperPairOkSig?: boolean;
  tamperAuthOkNonce?: boolean;
  skewAuthOkTs?: number;
  rpcHandler?: (req: JsonRpcRequest) => unknown;
}

class MockFlintHost {
  readonly server: WebSocketServer;
  readonly hostIdentity: DeviceIdentity;
  readonly hostName: string;
  readonly pairToken: string;
  readonly tokenExpiresAt: number;
  readonly trustedClients = new Set<string>();
  readonly eventLog: AnyMobileEventEnvelope[] = [];
  readonly receivedWireFrames: Record<string, unknown>[] = [];
  readonly rpcCalls: string[] = [];

  epoch: number;
  private seq = 0;
  private activeClientSessions = new Map<
    string,
    { sessionKey: Uint8Array; send: (frame: unknown) => void; close: () => void }
  >();
  private opts: MockHostOptions;
  private relaySocket: WebSocket | null = null;

  constructor(opts: MockHostOptions) {
    this.opts = opts;
    this.hostIdentity = opts.hostIdentity;
    this.hostName = opts.hostName;
    this.pairToken = opts.pairToken;
    this.tokenExpiresAt = opts.tokenExpiresAt;
    this.epoch = opts.epoch ?? 1797253000;
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/mobile/v1' });

    this.server.on('connection', (ws) => {
      const connId = `lan_${Math.random().toString(36).slice(2)}`;
      let sessionKey: Uint8Array | null = null;
      const send = (frame: unknown) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(frame));
        }
      };

      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        const newKey = this.handleInnerFrame(connId, frame, sessionKey, send, () => ws.close());
        if (newKey) {
          sessionKey = newKey;
          this.activeClientSessions.set(connId, {
            sessionKey,
            send,
            close: () => ws.close(),
          });
        }
      });

      ws.on('close', () => {
        this.activeClientSessions.delete(connId);
      });
    });
  }

  async waitReady(): Promise<string> {
    if (!this.server.address()) {
      await new Promise<void>((resolve) => this.server.once('listening', resolve));
    }
    const addr = this.server.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}/mobile/v1`;
  }

  async connectToRelay(relayBaseUrl: string): Promise<void> {
    const url = `${relayBaseUrl}?role=host&id=${encodeURIComponent(this.hostIdentity.deviceId)}`;
    const ws = new WebSocket(url);
    this.relaySocket = ws;
    const perClientKeys = new Map<string, Uint8Array>();

    await new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg['t'] === 'relay_challenge') {
          const sig = signRelayAuth(
            {
              role: 'host',
              deviceId: this.hostIdentity.deviceId,
              challenge: String(msg['challenge']),
            },
            this.hostIdentity.ed25519SecretKey,
          );
          ws.send(JSON.stringify({ t: 'relay_auth', sig }));
          return;
        }
        if (msg['t'] === 'relay_ready') {
          resolve();
          return;
        }
        if (msg['t'] === 'relay_error') {
          reject(new Error(`Host relay error: ${String(msg['code'])}`));
          return;
        }
        if (msg['t'] === 'relay_fwd') {
          const from = String(msg['from']);
          const inner = msg['frame'] as Record<string, unknown>;
          const sendToClient = (frame: unknown) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ t: 'relay_fwd', to: from, frame }));
            }
          };
          const newKey = this.handleInnerFrame(
            `relay_${from}`,
            inner,
            perClientKeys.get(from) ?? null,
            sendToClient,
            () => ws.close(),
          );
          if (newKey) {
            perClientKeys.set(from, newKey);
            this.activeClientSessions.set(`relay_${from}`, {
              sessionKey: newKey,
              send: sendToClient,
              close: () => ws.close(),
            });
          }
        }
      });
      ws.on('error', reject);
    });
  }

  emitEvent<E extends MobileEventEnvelope['event']>(
    event: E,
    payload: Extract<AnyMobileEventEnvelope, { event: E }>['payload'],
    options: { pushToConnected?: boolean } = {},
  ): AnyMobileEventEnvelope {
    const env = {
      seq: ++this.seq,
      epoch: this.epoch,
      event,
      payload,
    } as AnyMobileEventEnvelope;
    this.eventLog.push(env);

    if (options.pushToConnected !== false) {
      const notif = {
        jsonrpc: '2.0',
        method: 'mobile.event',
        params: env,
      };
      for (const session of this.activeClientSessions.values()) {
        session.send(sealJsonEnvelope(session.sessionKey, notif));
      }
    }
    return env;
  }

  dropAllClients(): void {
    for (const session of this.activeClientSessions.values()) {
      session.close();
    }
    this.activeClientSessions.clear();
  }

  async close(): Promise<void> {
    this.relaySocket?.close();
    this.relaySocket = null;
    for (const client of this.server.clients) {
      client.close();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handleInnerFrame(
    _connId: string,
    frame: Record<string, unknown>,
    currentKey: Uint8Array | null,
    send: (frame: unknown) => void,
    _close: () => void,
  ): Uint8Array | null {
    this.receivedWireFrames.push(frame);
    const t = frame['t'];

    if (t === 'pair_init') {
      const pairInit = frame as unknown as PairInitFrame;
      try {
        const { clientX25519 } = verifyPairInitFrame(pairInit, {
          expectedHostId: this.hostIdentity.deviceId,
          expectedPairToken: this.pairToken,
          tokenExpiresAt: this.tokenExpiresAt,
        });
        this.trustedClients.add(pairInit.clientId);
        const { frame: pairOk, sessionSalt } = createPairOkFrame({
          hostIdentity: this.hostIdentity,
          hostName: this.hostName,
          clientId: pairInit.clientId,
        });
        if (this.opts.tamperPairOkSig) {
          pairOk.sig = bytesToBase64Url(new Uint8Array(64).fill(7));
        }
        const key = deriveInitialPairSessionKey(
          this.hostIdentity.x25519SecretKey,
          clientX25519,
          sessionSalt,
        );
        send(pairOk);
        return key;
      } catch (err) {
        const code = err instanceof MobileAuthError ? err.code : 'invalid_signature';
        send({ t: 'auth_error', code, message: err instanceof Error ? err.message : String(err) });
        return null;
      }
    }

    if (t === 'auth_hello') {
      const hello = frame as unknown as AuthHelloFrame;
      try {
        const { clientEphemeralX25519 } = verifyAuthHelloFrame(hello, {
          expectedHostId: this.hostIdentity.deviceId,
          trustedClientIds: this.trustedClients,
        });
        const ts = nowUnixSecs() + (this.opts.skewAuthOkTs ?? 0);
        const { frame: authOk, ephemeralSecretKey, sessionSalt } = createAuthOkFrame({
          hostIdentity: this.hostIdentity,
          hostName: this.hostName,
          clientId: hello.clientId,
          clientNonce: this.opts.tamperAuthOkNonce ? bytesToBase64Url(new Uint8Array(32)) : hello.clientNonce,
          ts,
        });
        const key = deriveResumeSessionKey(
          ephemeralSecretKey,
          clientEphemeralX25519,
          sessionSalt,
        );
        send(authOk);
        return key;
      } catch (err) {
        const code = err instanceof MobileAuthError ? err.code : 'invalid_signature';
        send({ t: 'auth_error', code, message: err instanceof Error ? err.message : String(err) });
        return null;
      }
    }

    if (t === 'enc' && currentKey) {
      const req = openJsonEnvelope<JsonRpcRequest>(currentKey, frame as unknown as EncryptedEnvelope);
      this.rpcCalls.push(req.method);
      try {
        const result = this.handleRpc(req);
        send(sealJsonEnvelope(currentKey, { jsonrpc: '2.0', id: req.id, result }));
      } catch (err) {
        if (err instanceof MobileRpcError) {
          send(
            sealJsonEnvelope(currentKey, {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: err.rpcCode, message: err.message, data: err.data },
            }),
          );
        } else {
          send(
            sealJsonEnvelope(currentKey, {
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      }
    }

    return null;
  }

  private handleRpc(req: JsonRpcRequest): unknown {
    if (this.opts.rpcHandler) {
      const custom = this.opts.rpcHandler(req);
      if (custom !== undefined) return custom;
    }

    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case 'mobile.host.status':
        return {
          hostId: this.hostIdentity.deviceId,
          hostName: this.hostName,
          daemonVersion: '1.0.0-test',
          activeAssistants: 2,
          pendingApprovals: 1,
          runningJobs: 1,
          epoch: this.epoch,
          latestSeq: this.seq,
        };
      case 'mobile.events.sync': {
        const afterSeq = Number(params['afterSeq'] ?? 0);
        const reqEpoch = Number(params['epoch'] ?? 0);
        const truncated = reqEpoch !== 0 && reqEpoch !== this.epoch;
        const events = truncated
          ? [...this.eventLog]
          : this.eventLog.filter((e) => e.seq > afterSeq);
        return {
          epoch: this.epoch,
          latestSeq: this.seq,
          truncated,
          events,
        };
      }
      case 'mobile.assistants.list':
        return {
          assistants: [
            { assistantId: 'asst_1', name: 'Assistant Alpha', status: 'idle' },
          ],
        };
      case 'mobile.chat.send':
        return {
          sessionId: String(params['sessionId'] ?? 'sess_new'),
          turnId: 'turn_1',
          queued: false,
        };
      case 'mobile.approvals.resolve':
        return {
          ok: true,
          approvalId: String(params['approvalId']),
        };
      case 'mobile.cockpit.overview':
        return {
          missions: [],
          assistants: [],
          bgJobs: [],
          workers: [],
          alerts: [],
          updatedAt: nowUnixSecs(),
        };
      case 'mobile.job.detail':
        return {
          id: String(params['id']),
          kind: params['kind'],
          title: 'Build job',
          status: 'running',
          logTail: ['line 1', 'line 2'],
          updatedAt: nowUnixSecs(),
        };
      case 'mobile.job.action':
      case 'mobile.alert.dismiss':
        return { ok: true };
      default:
        throw new MobileRpcError(-32601, `Method not found: ${req.method}`);
    }
  }
}

class MockRelayServer {
  readonly server: WebSocketServer;
  private readonly hosts = new Map<string, WebSocket>();
  private readonly clients = new Map<string, { ws: WebSocket; targetHostId: string }>();
  forceRejectClientAuth = false;
  authSuccessCount = 0;

  constructor() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/v1/tunnel' });
    this.server.on('connection', (ws, req) => {
      const parsed = new URL(req.url ?? '', 'http://127.0.0.1');
      const role = parsed.searchParams.get('role') as 'host' | 'client' | null;
      const id = parsed.searchParams.get('id') ?? '';
      const target = parsed.searchParams.get('target') ?? '';

      if ((role !== 'host' && role !== 'client') || !id) {
        ws.send(JSON.stringify({ t: 'relay_error', code: 'bad_request', message: 'Missing params' }));
        ws.close();
        return;
      }

      const challenge = bytesToBase64Url(new Uint8Array(nodeRandomBytes(32)));
      let authed = false;
      ws.send(JSON.stringify({ t: 'relay_challenge', challenge }));

      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (!authed) {
          if (frame['t'] !== 'relay_auth' || typeof frame['sig'] !== 'string') {
            ws.send(JSON.stringify({ t: 'relay_error', code: 'auth_failed', message: 'Expected relay_auth' }));
            ws.close();
            return;
          }
          const ok =
            !(role === 'client' && this.forceRejectClientAuth) &&
            verifyRelayAuth({ role, deviceId: id, challenge }, frame['sig']);
          if (!ok) {
            ws.send(JSON.stringify({ t: 'relay_error', code: 'auth_failed', message: 'Invalid signature' }));
            ws.close();
            return;
          }
          authed = true;
          this.authSuccessCount++;

          if (role === 'host') {
            this.hosts.set(id, ws);
            ws.send(JSON.stringify({ t: 'relay_ready', peerOnline: false }));
            for (const client of this.clients.values()) {
              if (client.targetHostId === id && client.ws.readyState === WebSocket.OPEN) {
                client.ws.send(
                  JSON.stringify({ t: 'relay_peer_status', peerId: id, online: true }),
                );
              }
            }
          } else {
            this.clients.set(id, { ws, targetHostId: target });
            const hostOnline = this.hosts.has(target);
            ws.send(JSON.stringify({ t: 'relay_ready', peerOnline: hostOnline }));
          }
          return;
        }

        if (role === 'client') {
          const hostWs = this.hosts.get(target);
          if (!hostWs || hostWs.readyState !== WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                t: 'relay_error',
                code: 'host_offline',
                message: 'Target host is offline',
              }),
            );
            return;
          }
          hostWs.send(JSON.stringify({ t: 'relay_fwd', from: id, frame }));
        } else {
          if (frame['t'] === 'relay_fwd') {
            const to = String(frame['to']);
            const client = this.clients.get(to);
            if (client && client.ws.readyState === WebSocket.OPEN) {
              client.ws.send(JSON.stringify(frame['frame']));
            }
          }
        }
      });

      ws.on('close', () => {
        if (role === 'host' && this.hosts.get(id) === ws) {
          this.hosts.delete(id);
          for (const client of this.clients.values()) {
            if (client.targetHostId === id && client.ws.readyState === WebSocket.OPEN) {
              client.ws.send(JSON.stringify({ t: 'relay_peer_status', peerId: id, online: false }));
            }
          }
        } else if (role === 'client' && this.clients.get(id)?.ws === ws) {
          this.clients.delete(id);
        }
      });
    });
  }

  async waitReady(): Promise<string> {
    if (!this.server.address()) {
      await new Promise<void>((resolve) => this.server.once('listening', resolve));
    }
    const addr = this.server.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}/v1/tunnel`;
  }

  async close(): Promise<void> {
    for (const c of this.server.clients) c.close();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('AdaptiveMobileTransport & FlintMobileClient', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('pairs over LAN direct and executes encrypted JSON-RPC 2.0 requests', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Flint-Test-Desktop',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    const lanUrl = await host.waitReady();

    const qrPayload: PairingQrPayload = {
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Flint-Test-Desktop',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [lanUrl], relay: null },
    };

    const states: MobileConnectionState[] = [];
    const client = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      autoReconnect: false,
    });
    cleanups.push(() => client.disconnect());
    client.onStateChange((s) => states.push(s));

    const paired = await client.pair(buildPairingUri(qrPayload), 'Pixel 9 Pro');
    expect(paired.hostId).toBe(hostIdentity.deviceId);
    expect(paired.hostName).toBe('Flint-Test-Desktop');
    expect(client.getState()).toBe('connected_lan');
    expect(client.getActiveRoute()).toBe('lan');
    expect(states).toEqual(['pairing', 'connected_lan']);

    const [status, assistants, sendRes, approvalRes, overview, jobDetail, jobAct, dismissRes] =
      await Promise.all([
        client.getHostStatus(),
        client.listAssistants(),
        client.sendChat({ assistantId: 'asst_1', content: 'Hello Flint' }),
        client.resolveApproval({ approvalId: 'apr_1', decision: 'allow_once' }),
        client.getCockpitOverview(),
        client.getJobDetail({ kind: 'bg_job', id: 'job_1', tailLines: 20 }),
        client.jobAction({ kind: 'bg_job', id: 'job_1', action: 'cancel' }),
        client.dismissAlert({ alertId: 'alert_1' }),
      ]);

    expect(status.hostName).toBe('Flint-Test-Desktop');
    expect(assistants.assistants[0]?.name).toBe('Assistant Alpha');
    expect(sendRes.turnId).toBe('turn_1');
    expect(approvalRes.ok).toBe(true);
    expect(overview.updatedAt).toBeGreaterThan(0);
    expect(jobDetail.logTail).toEqual(['line 1', 'line 2']);
    expect(jobAct.ok).toBe(true);
    expect(dismissRes.ok).toBe(true);

    // Verify all post-handshake wire frames were encrypted envelopes
    const encFrames = host.receivedWireFrames.filter((f) => f['t'] === 'enc');
    expect(encFrames.length).toBe(8);
    expect(host.receivedWireFrames[0]?.['t']).toBe('pair_init');

    // Verify JSON-RPC error propagates as MobileRpcError
    await expect(
      client.abortChat({ assistantId: 'asst_1', sessionId: 'sess_1' }),
    ).rejects.toThrow(MobileRpcError);
  });

  it('falls back seamlessly from timed-out LAN probe to Relay with challenge-response auth', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const relay = new MockRelayServer();
    cleanups.push(() => relay.close());
    const relayUrl = await relay.waitReady();

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Relay-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    await host.waitReady();
    await host.connectToRelay(relayUrl);

    // Custom WebSocketFactory that stalls any LAN URL so LAN probe hits timeout,
    // while delegating Relay URLs to real ws client.
    const realFactory = createWsFactory();
    const stalledLanSockets: WebSocketLike[] = [];
    const hybridFactory: WebSocketFactory = (url) => {
      if (url.includes('/mobile/v1')) {
        const hangingSocket: WebSocketLike = {
          readyState: 0,
          send() {},
          close() {
            (this as { readyState: number }).readyState = 3;
          },
          onopen: null,
          onmessage: null,
          onerror: null,
          onclose: null,
        };
        stalledLanSockets.push(hangingSocket);
        return hangingSocket;
      }
      return realFactory(url);
    };

    const qrPayload: PairingQrPayload = {
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Relay-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: {
        lan: ['ws://192.0.2.1:18790/mobile/v1'],
        relay: relayUrl,
      },
    };

    const client = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: hybridFactory,
      lanProbeTimeoutMs: 120,
      autoReconnect: false,
    });
    cleanups.push(() => client.disconnect());

    const startedAt = Date.now();
    const paired = await client.pair(buildPairingUri(qrPayload), 'OnePlus 13');
    const elapsed = Date.now() - startedAt;

    expect(paired.hostId).toBe(hostIdentity.deviceId);
    expect(client.getState()).toBe('connected_relay');
    expect(client.getActiveRoute()).toBe('relay');
    expect(stalledLanSockets.length).toBe(1);
    expect(stalledLanSockets[0]?.readyState).toBe(3); // closed on timeout
    expect(relay.authSuccessCount).toBe(2); // host + client
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(3000);

    const status = await client.getHostStatus();
    expect(status.hostId).toBe(hostIdentity.deviceId);
  });

  it('waits for relay_peer_status online=true when host connects slightly after client', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const relay = new MockRelayServer();
    cleanups.push(() => relay.close());
    const relayUrl = await relay.waitReady();

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Late-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    await host.waitReady();

    const peerStatuses: boolean[] = [];
    const client = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      handshakeTimeoutMs: 3000,
      autoReconnect: false,
    });
    cleanups.push(() => client.disconnect());
    client.onPeerStatus((st) => peerStatuses.push(st.online));

    const qrUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Late-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [], relay: relayUrl },
    });

    // Connect host 80ms later
    setTimeout(() => {
      void host.connectToRelay(relayUrl);
    }, 80);

    const paired = await client.pair(qrUri, 'Phone');
    expect(paired.hostName).toBe('Late-Host');
    expect(client.getState()).toBe('connected_relay');
    expect(peerStatuses).toContain(true);
  });

  it('reconnects via auth_hello and auto-syncs missed events in strict order without duplicates', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Reconnect-Host',
      pairToken,
      tokenExpiresAt: exp,
      epoch: 1797255000,
    });
    cleanups.push(() => host.close());
    const lanUrl = await host.waitReady();

    const client = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      autoReconnect: true,
      initialBackoffMs: 50,
      maxBackoffMs: 200,
    });
    cleanups.push(() => client.disconnect());

    const receivedEvents: AnyMobileEventEnvelope[] = [];
    const deltaTexts: string[] = [];
    client.onEvent((env) => receivedEvents.push(env));
    client.onEventType('mobile.chat.delta', (payload) => deltaTexts.push(payload.delta));

    const qrUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Reconnect-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [lanUrl], relay: null },
    });

    await client.pair(qrUri, 'Pixel 9 Pro');
    await client.getHostStatus();

    // Emit 2 live events before drop
    host.emitEvent('mobile.chat.delta', {
      assistantId: 'a1',
      sessionId: 's1',
      turnId: 't1',
      delta: 'part-1 ',
    });
    host.emitEvent('mobile.chat.delta', {
      assistantId: 'a1',
      sessionId: 's1',
      turnId: 't1',
      delta: 'part-2 ',
    });

    await waitForCondition(() => receivedEvents.length === 2);
    expect(client.getSyncCursor()).toEqual({ epoch: 1797255000, lastSeq: 2 });

    // Simulate sudden network drop while host keeps emitting events offline
    host.dropAllClients();
    await waitForCondition(() => client.getState() === 'disconnected');

    host.emitEvent(
      'mobile.chat.delta',
      { assistantId: 'a1', sessionId: 's1', turnId: 't1', delta: 'part-3 ' },
      { pushToConnected: false },
    );
    host.emitEvent(
      'mobile.chat.delta',
      { assistantId: 'a1', sessionId: 's1', turnId: 't1', delta: 'part-4 ' },
      { pushToConnected: false },
    );
    host.emitEvent(
      'mobile.chat.turn_state',
      { assistantId: 'a1', sessionId: 's1', turnId: 't1', state: 'completed' },
      { pushToConnected: false },
    );

    // Wait for automatic reconnect + auth_hello + automatic mobile.events.sync catch-up
    await waitForCondition(() => receivedEvents.length === 5, 3000);

    expect(client.getState()).toBe('connected_lan');
    expect(receivedEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(deltaTexts).toEqual(['part-1 ', 'part-2 ', 'part-3 ', 'part-4 ']);
    expect(host.receivedWireFrames.some((f) => f['t'] === 'auth_hello')).toBe(true);
    expect(host.rpcCalls).toContain('mobile.events.sync');

    // Emit one more live event after catch-up
    host.emitEvent('mobile.host.heartbeat', {
      hostId: hostIdentity.deviceId,
      epoch: 1797255000,
      latestSeq: 6,
      ts: nowUnixSecs(),
    });
    await waitForCondition(() => receivedEvents.length === 6);
    expect(receivedEvents.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(client.getSyncCursor()).toEqual({ epoch: 1797255000, lastSeq: 6 });
  });

  it('rejects expired QR tokens, invalid host signatures, tampered nonces, clock skew, and failed relay auth', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));

    // 1. Expired QR URI rejected locally before connecting
    const expiredUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Expired-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp: nowUnixSecs() - 10,
      endpoints: { lan: ['ws://127.0.0.1:1/mobile/v1'] },
    });
    const client1 = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      autoReconnect: false,
    });
    await expect(client1.pair(expiredUri, 'Phone')).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileAuthError && err.code === 'expired_token',
    );

    // 2. Host returns invalid pair_ok signature -> client rejects with invalid_signature
    const exp = nowUnixSecs() + 300;
    const tamperedHost = new MockFlintHost({
      hostIdentity,
      hostName: 'Tampered-Host',
      pairToken,
      tokenExpiresAt: exp,
      tamperPairOkSig: true,
    });
    cleanups.push(() => tamperedHost.close());
    const tamperedLan = await tamperedHost.waitReady();

    const validUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Tampered-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [tamperedLan] },
    });
    await expect(client1.pair(validUri, 'Phone')).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_signature',
    );

    // 3. Untrusted client connecting via connect() gets auth_error(untrusted_device)
    const normalHost = new MockFlintHost({
      hostIdentity,
      hostName: 'Strict-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => normalHost.close());
    const normalLan = await normalHost.waitReady();

    await expect(
      client1.connect({
        hostId: hostIdentity.deviceId,
        hostName: 'Strict-Host',
        hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
        endpoints: { lan: [normalLan] },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileAuthError && err.code === 'untrusted_device',
    );

    // 4. Clock skew on auth_ok (>300s) rejected by client
    const skewedHost = new MockFlintHost({
      hostIdentity,
      hostName: 'Skew-Host',
      pairToken,
      tokenExpiresAt: exp,
      skewAuthOkTs: 400,
    });
    skewedHost.trustedClients.add(clientIdentity.deviceId);
    cleanups.push(() => skewedHost.close());
    const skewedLan = await skewedHost.waitReady();

    await expect(
      client1.connect({
        hostId: hostIdentity.deviceId,
        hostName: 'Skew-Host',
        hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
        endpoints: { lan: [skewedLan] },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileAuthError && err.code === 'clock_skew',
    );

    // 5. Tampered clientNonce in auth_ok rejected
    const badNonceHost = new MockFlintHost({
      hostIdentity,
      hostName: 'BadNonce-Host',
      pairToken,
      tokenExpiresAt: exp,
      tamperAuthOkNonce: true,
    });
    badNonceHost.trustedClients.add(clientIdentity.deviceId);
    cleanups.push(() => badNonceHost.close());
    const badNonceLan = await badNonceHost.waitReady();

    await expect(
      client1.connect({
        hostId: hostIdentity.deviceId,
        hostName: 'BadNonce-Host',
        hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
        endpoints: { lan: [badNonceLan] },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileAuthError && err.code === 'invalid_signature',
    );

    // 6. Relay auth_failed rejects with MobileRelayError
    const relay = new MockRelayServer();
    relay.forceRejectClientAuth = true;
    cleanups.push(() => relay.close());
    const relayUrl = await relay.waitReady();

    await expect(
      client1.connect({
        hostId: hostIdentity.deviceId,
        hostName: 'Relay-Reject',
        hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
        endpoints: { lan: [], relay: relayUrl },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MobileRelayError && err.code === 'auth_failed',
    );
  });

  it('rejects replayed encrypted frames, ignores malformed binary UTF-8 frames, and keeps connection healthy', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Replay-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    const lanUrl = await host.waitReady();

    let capturedSocket: WebSocket | null = null;
    const sentPayloads: string[] = [];
    host.server.on('connection', (ws) => {
      capturedSocket = ws;
      const origSend = ws.send.bind(ws);
      ws.send = ((data: unknown, ...rest: unknown[]) => {
        if (typeof data === 'string') {
          sentPayloads.push(data);
        }
        return (origSend as (...args: unknown[]) => unknown)(data, ...rest);
      }) as WebSocket['send'];
    });

    const receivedEvents: AnyMobileEventEnvelope[] = [];
    const errors: Error[] = [];
    const client = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      autoReconnect: false,
      requestTimeoutMs: 5000,
    });
    cleanups.push(() => client.disconnect());
    client.onEvent((env) => receivedEvents.push(env));
    client.onError((err) => errors.push(err));

    const qrUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Replay-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [lanUrl], relay: null },
    });

    await client.pair(qrUri, 'Test Phone');
    expect(capturedSocket).not.toBeNull();
    const serverWs = capturedSocket!;

    // Inject invalid UTF-8 binary frame - must NOT throw uncaught exception or break connection
    serverWs.send(Buffer.from([0xff, 0xfe, 0x80]));

    const beforeCount = sentPayloads.length;
    host.emitEvent('mobile.chat.delta', {
      assistantId: 'a1',
      sessionId: 's1',
      turnId: 't1',
      delta: 'hello-once',
    });
    await waitForCondition(() => receivedEvents.length === 1);
    const replayedFrame = sentPayloads.slice(beforeCount).find((raw) => raw.includes('"t":"enc"'));
    expect(replayedFrame).toBeDefined();

    // Replay exact encrypted frame with duplicate AES-GCM nonce
    serverWs.send(replayedFrame!);
    await waitForCondition(() => errors.some((e) => e.message.includes('replayed AES-GCM nonce')));
    expect(receivedEvents).toHaveLength(1);

    // Connection still serves legitimate RPCs after malformed + replayed frames
    const status = await client.getHostStatus();
    expect(status.hostName).toBe('Replay-Host');
  });

  it('aborts in-flight LAN probe immediately on disconnect and closes silent sockets on heartbeat timeout', async () => {
    const hostIdentity = generateDeviceIdentity();
    const clientIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    // 1. Stalled LAN probe cancelled immediately via disconnect()
    let closedCount = 0;
    let probeCreatedResolve: (() => void) | null = null;
    const probeCreated = new Promise<void>((resolve) => {
      probeCreatedResolve = resolve;
    });
    const hangingFactory: WebSocketFactory = () => {
      let readyState = 0;
      const sock: WebSocketLike = {
        get readyState() {
          return readyState;
        },
        send() {},
        close() {
          closedCount++;
          readyState = 3;
        },
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
      };
      probeCreatedResolve?.();
      return sock;
    };

    const cancellingClient = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: hangingFactory,
      lanProbeTimeoutMs: 5000,
      autoReconnect: false,
    });

    const startedAt = Date.now();
    const connectPromise = cancellingClient.connect({
      hostId: hostIdentity.deviceId,
      hostName: 'Stalled-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      endpoints: { lan: ['ws://192.0.2.99:18790/mobile/v1'], relay: null },
    });

    await probeCreated;
    cancellingClient.disconnect();
    await expect(connectPromise).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(closedCount).toBeGreaterThanOrEqual(1);

    // 2. Heartbeat timeout drops silent dead socket and transitions to disconnected
    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Silent-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    const lanUrl = await host.waitReady();

    const hbClient = new FlintMobileClient({
      identity: clientIdentity,
      webSocketFactory: createWsFactory(),
      autoReconnect: false,
      heartbeatIntervalMs: 60,
      heartbeatTimeoutMs: 80,
    });
    cleanups.push(() => hbClient.disconnect());

    const qrUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Silent-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: [lanUrl], relay: null },
    });

    await hbClient.pair(qrUri, 'HB Phone');
    expect(hbClient.getState()).toBe('connected_lan');

    // MockFlintHost does not reply to ping -> heartbeat timeout should close connection
    await waitForCondition(() => hbClient.getState() === 'disconnected', 1500);
    expect(hbClient.getState()).toBe('disconnected');
    expect(host.receivedWireFrames.some((f) => f['t'] === 'ping')).toBe(true);
  });

  it('rejects non-WebSocket endpoint schemes in QR URI and accepts trailing hash fragments', async () => {
    const hostIdentity = generateDeviceIdentity();
    const pairToken = bytesToHex(new Uint8Array(nodeRandomBytes(32)));
    const exp = nowUnixSecs() + 300;

    const badSchemeUri = buildPairingUri({
      v: 1,
      hostId: hostIdentity.deviceId,
      hostName: 'Bad-Scheme-Host',
      hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
      pairToken,
      exp,
      endpoints: { lan: ['http://192.0.2.10:18790/mobile/v1'], relay: null },
    });
    const client = new FlintMobileClient({
      identity: generateDeviceIdentity(),
      webSocketFactory: createWsFactory(),
      autoReconnect: false,
    });
    await expect(client.pair(badSchemeUri, 'Phone')).rejects.toThrow(/ws:\/\/ or wss:\/\//);

    const host = new MockFlintHost({
      hostIdentity,
      hostName: 'Hash-Host',
      pairToken,
      tokenExpiresAt: exp,
    });
    cleanups.push(() => host.close());
    const lanUrl = await host.waitReady();
    const validUriWithFragment =
      buildPairingUri({
        v: 1,
        hostId: hostIdentity.deviceId,
        hostName: 'Hash-Host',
        hostX25519: bytesToBase64Url(hostIdentity.x25519PublicKey),
        pairToken,
        exp,
        endpoints: { lan: [lanUrl], relay: null },
      }) + '#scanned-from-camera';

    const paired = await client.pair(validUriWithFragment, 'Phone');
    cleanups.push(() => client.disconnect());
    expect(paired.hostName).toBe('Hash-Host');
  });
});
