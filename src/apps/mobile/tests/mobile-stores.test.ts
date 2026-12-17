import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import {
  FlintMobileClient,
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
  verifyAuthHelloFrame,
  verifyPairInitFrame,
  type AnyMobileEventEnvelope,
  type AuthHelloFrame,
  type EncryptedEnvelope,
  type JsonRpcRequest,
  type PairInitFrame,
  type WebSocketFactory,
  type WebSocketLike,
} from '@flint/mobile-sdk';
import {
  MobileSecurePersistence,
  createMemoryStorage,
} from '../src/storage/secureStore';
import {
  configureConnectionStoreDeps,
  resetConnectionStoreDeps,
  useConnectionStore,
} from '../src/store/useConnectionStore';
import {
  jobDetailKey,
  sortAssistantsWithChiefFirst,
  useFlintMobileStore,
} from '../src/store/useFlintMobileStore';

function createNodeWsFactory(): WebSocketFactory {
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
    ws.on('message', (data) =>
      wrapper.onmessage?.({
        data: typeof data === 'string' ? data : data.toString('utf8'),
      }),
    );
    ws.on('error', (err) => wrapper.onerror?.(err));
    ws.on('close', (code, reason) =>
      wrapper.onclose?.({ code, reason: reason.toString('utf8') }),
    );
    return wrapper;
  };
}

class LocalTestHost {
  readonly server: WebSocketServer;
  readonly hostIdentity = generateDeviceIdentity();
  readonly pairToken = bytesToHex(new Uint8Array(randomBytes(32)));
  readonly exp = nowUnixSecs() + 300;
  readonly trusted = new Set<string>();
  readonly epoch = 1797259000;
  seq = 1;
  private activePush: ((env: AnyMobileEventEnvelope) => void) | null = null;
  pendingApprovals = [
    {
      approvalId: 'apr_1',
      assistantId: 'chief',
      sessionId: 'sess_chief',
      kind: 'kernel_permission',
      title: 'Run remote cargo check',
      command: 'cargo test -p flint-mobile-protocol',
      riskLevel: 'medium',
      status: 'pending',
      createdAt: nowUnixSecs() - 10,
    },
  ];
  resolvedApprovals: Array<Record<string, unknown>> = [];
  alerts = [
    {
      alertId: 'al_1',
      kind: 'stalled_worker',
      severity: 'warning',
      title: 'Worker idle > 5m',
      message: 'Check worker logs',
      createdAt: nowUnixSecs() - 30,
    },
  ];

  constructor() {
    this.server = new WebSocketServer({ host: '127.0.0.1', port: 0, path: '/mobile/v1' });
    this.server.on('connection', (ws) => {
      let key: Uint8Array | null = null;
      const send = (frame: unknown) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(frame));
      };

      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (frame['t'] === 'pair_init') {
          const p = frame as unknown as PairInitFrame;
          const { clientX25519 } = verifyPairInitFrame(p, {
            expectedHostId: this.hostIdentity.deviceId,
            expectedPairToken: this.pairToken,
            tokenExpiresAt: this.exp,
          });
          this.trusted.add(p.clientId);
          const { frame: ok, sessionSalt } = createPairOkFrame({
            hostIdentity: this.hostIdentity,
            hostName: 'Test-PC',
            clientId: p.clientId,
          });
          key = deriveInitialPairSessionKey(
            this.hostIdentity.x25519SecretKey,
            clientX25519,
            sessionSalt,
          );
          this.activePush = (env) => {
            if (key) {
              send(
                sealJsonEnvelope(key, {
                  jsonrpc: '2.0',
                  method: 'mobile.event',
                  params: env,
                }),
              );
            }
          };
          send(ok);
          return;
        }
        if (frame['t'] === 'auth_hello') {
          const h = frame as unknown as AuthHelloFrame;
          const { clientEphemeralX25519 } = verifyAuthHelloFrame(h, {
            expectedHostId: this.hostIdentity.deviceId,
            trustedClientIds: this.trusted,
          });
          const { frame: ok, ephemeralSecretKey, sessionSalt } = createAuthOkFrame({
            hostIdentity: this.hostIdentity,
            hostName: 'Test-PC',
            clientId: h.clientId,
            clientNonce: h.clientNonce,
          });
          key = deriveResumeSessionKey(
            ephemeralSecretKey,
            clientEphemeralX25519,
            sessionSalt,
          );
          send(ok);
          return;
        }
        if (frame['t'] === 'enc' && key) {
          const req = openJsonEnvelope<JsonRpcRequest>(
            key,
            frame as unknown as EncryptedEnvelope,
          );
          const result = this.handleRpc(req);
          send(sealJsonEnvelope(key, { jsonrpc: '2.0', id: req.id, result }));
        }
      });
    });
  }

  async start(): Promise<string> {
    if (!this.server.address()) {
      await new Promise<void>((r) => this.server.once('listening', r));
    }
    const addr = this.server.address() as AddressInfo;
    return `ws://127.0.0.1:${addr.port}/mobile/v1`;
  }

  async getQrUri(): Promise<string> {
    const lanUrl = await this.start();
    return buildPairingUri({
      v: 1,
      hostId: this.hostIdentity.deviceId,
      hostName: 'Test-PC',
      hostX25519: bytesToBase64Url(this.hostIdentity.x25519PublicKey),
      pairToken: this.pairToken,
      exp: this.exp,
      endpoints: { lan: [lanUrl], relay: null },
    });
  }

  pushEvent(env: AnyMobileEventEnvelope): void {
    this.activePush?.(env);
  }

  async close(): Promise<void> {
    for (const c of this.server.clients) c.close();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private handleRpc(req: JsonRpcRequest): unknown {
    const params = (req.params ?? {}) as Record<string, unknown>;
    switch (req.method) {
      case 'mobile.host.status':
        return {
          hostId: this.hostIdentity.deviceId,
          hostName: 'Test-PC',
          daemonVersion: '1.0.0',
          activeAssistants: 2,
          pendingApprovals: this.pendingApprovals.length,
          runningJobs: 1,
          epoch: this.epoch,
          latestSeq: this.seq,
        };
      case 'mobile.assistants.list':
        return {
          assistants: [
            { assistantId: 'asst_coder', name: 'Coder', role: 'coder', status: 'idle', updatedAt: 200 },
            { assistantId: 'chief', name: 'Chief', role: 'chief', status: 'running', updatedAt: 100 },
          ],
        };
      case 'mobile.sessions.list':
        return {
          sessions: [
            {
              sessionId: 'sess_chief',
              assistantId: String(params['assistantId']),
              title: 'Main Thread',
              updatedAt: nowUnixSecs(),
            },
          ],
        };
      case 'mobile.session.history':
        return {
          sessionId: String(params['sessionId']),
          turns: [
            {
              turnId: 't_0',
              role: 'assistant',
              content: 'Welcome back',
              state: 'completed',
              createdAt: nowUnixSecs() - 60,
            },
          ],
          hasMore: false,
        };
      case 'mobile.session.subscribe':
        return { subscribed: true, latestSeq: this.seq, epoch: this.epoch };
      case 'mobile.chat.send':
        return {
          sessionId: String(params['sessionId'] ?? 'sess_chief'),
          turnId: 't_reply_1',
          queued: false,
        };
      case 'mobile.chat.abort':
        return { aborted: true };
      case 'mobile.approvals.list':
        return {
          pending: [...this.pendingApprovals],
          recentResolved: [...this.resolvedApprovals],
        };
      case 'mobile.approvals.resolve': {
        const id = String(params['approvalId']);
        const item = this.pendingApprovals.find((a) => a.approvalId === id);
        this.pendingApprovals = this.pendingApprovals.filter((a) => a.approvalId !== id);
        if (item) {
          this.resolvedApprovals.unshift({
            ...item,
            status: 'resolved',
            decision: params['decision'],
            resolvedAt: nowUnixSecs(),
          });
        }
        return { ok: true, approvalId: id };
      }
      case 'mobile.cockpit.overview':
        return {
          missions: [{ missionId: 'm1', title: 'M2 Build', status: 'running', leadAssistantId: 'chief' }],
          assistants: [
            { assistantId: 'asst_coder', name: 'Coder', role: 'coder' },
            { assistantId: 'chief', name: 'Chief', role: 'chief' },
          ],
          bgJobs: [{ id: 'j1', kind: 'bg_job', title: 'cargo check', status: 'running', updatedAt: nowUnixSecs() }],
          workers: [{ id: 'w1', kind: 'worker', title: 'verifier', status: 'running', updatedAt: nowUnixSecs() }],
          alerts: [...this.alerts],
          updatedAt: nowUnixSecs(),
        };
      case 'mobile.job.detail':
        return {
          id: String(params['id']),
          kind: params['kind'],
          title: 'cargo check',
          status: 'running',
          logTail: ['compiling...', 'all tests passed'],
          updatedAt: nowUnixSecs(),
        };
      case 'mobile.job.action':
        return { ok: true };
      case 'mobile.alert.dismiss':
        if (params['dismissAll']) this.alerts = [];
        else if (params['alertId']) {
          this.alerts = this.alerts.filter((a) => a.alertId !== params['alertId']);
        }
        return { ok: true };
      case 'mobile.events.sync':
        return { epoch: this.epoch, latestSeq: this.seq, truncated: false, events: [] };
      default:
        return {};
    }
  }
}

describe('MobileSecurePersistence', () => {
  it('persists and restores client identity, hosts, activeHostId, and deviceName', async () => {
    const storage = createMemoryStorage();
    const persistence = new MobileSecurePersistence(storage);

    const id1 = await persistence.loadOrCreateIdentity();
    const id2 = await persistence.loadOrCreateIdentity();
    expect(id2.deviceId).toBe(id1.deviceId);
    expect(id2.ed25519SecretKey).toEqual(id1.ed25519SecretKey);
    expect(id2.x25519SecretKey).toEqual(id1.x25519SecretKey);

    await persistence.saveDeviceName('Pixel 9 Pro');
    expect(await persistence.loadDeviceName()).toBe('Pixel 9 Pro');

    const hostsAfterUpsert = await persistence.upsertPairedHost({
      hostId: 'host_a',
      hostName: 'PC-A',
      hostX25519: 'x25519_a',
      endpoints: { lan: ['ws://192.0.2.2:18790/mobile/v1'] },
    });
    expect(hostsAfterUpsert).toHaveLength(1);
    await persistence.saveActiveHostId('host_a');
    expect(await persistence.loadActiveHostId()).toBe('host_a');

    const afterRemove = await persistence.removePairedHost('host_a');
    expect(afterRemove).toHaveLength(0);
  });
});

describe('useConnectionStore + useFlintMobileStore end-to-end with real @flint/mobile-sdk', () => {
  let host: LocalTestHost;

  beforeEach(() => {
    host = new LocalTestHost();
    useConnectionStore.getState().disconnect();
    useFlintMobileStore.getState().resetAll();
    useConnectionStore.setState({
      initialized: false,
      identity: null,
      hosts: [],
      activeHostId: null,
      connectionState: 'disconnected',
      activeRoute: null,
      peerOnline: null,
      isDemoMode: false,
      networkType: 'wifi',
      networkConnected: true,
      lastError: null,
    });
  });

  afterEach(async () => {
    useConnectionStore.getState().disconnect();
    useFlintMobileStore.getState().resetAll();
    resetConnectionStoreDeps();
    await host.close();
  });

  it('pairs via QR URI, pins Chief first, streams chat deltas, syncs approvals, and reads job logs', async () => {
    const persistence = new MobileSecurePersistence(createMemoryStorage());
    configureConnectionStoreDeps({
      persistence,
      clientFactory: (identity) =>
        new FlintMobileClient({
          identity,
          webSocketFactory: createNodeWsFactory(),
          autoReconnect: false,
        }),
    });

    const qrUri = await host.getQrUri();
    const paired = await useConnectionStore
      .getState()
      .pairByQrUri(qrUri, 'Flint-Test-Pixel');

    expect(paired.hostName).toBe('Test-PC');
    expect(useConnectionStore.getState().connectionState).toBe('connected_lan');
    expect(useConnectionStore.getState().hosts).toHaveLength(1);

    // Chief must be sorted first even though host returned Coder first
    const mobile = useFlintMobileStore.getState();
    expect(mobile.assistants[0]?.assistantId).toBe('chief');
    expect(mobile.selectedAssistantId).toBe('chief');
    expect(mobile.pendingApprovals).toHaveLength(1);
    expect(mobile.cockpit?.missions).toHaveLength(1);

    // Send chat message & receive streamed thinking + text + tool deltas
    await mobile.sendMessage('Check build status');
    host.pushEvent({
      seq: ++host.seq,
      epoch: host.epoch,
      event: 'mobile.chat.delta',
      payload: {
        assistantId: 'chief',
        sessionId: 'sess_chief',
        turnId: 't_reply_1',
        channel: 'thinking',
        delta: 'Checking build-node... ',
      },
    });
    host.pushEvent({
      seq: ++host.seq,
      epoch: host.epoch,
      event: 'mobile.chat.delta',
      payload: {
        assistantId: 'chief',
        sessionId: 'sess_chief',
        turnId: 't_reply_1',
        channel: 'text',
        delta: 'All green!',
      },
    });
    host.pushEvent({
      seq: ++host.seq,
      epoch: host.epoch,
      event: 'mobile.chat.turn_state',
      payload: {
        assistantId: 'chief',
        sessionId: 'sess_chief',
        turnId: 't_reply_1',
        state: 'completed',
      },
    });

    await vi.waitFor(() => {
      const turns = useFlintMobileStore.getState().turnsBySession['sess_chief'] ?? [];
      const reply = turns.find((t) => t.turnId === 't_reply_1');
      expect(reply?.content).toBe('All green!');
      expect(reply?.thinking).toBe('Checking build-node... ');
      expect(reply?.state).toBe('completed');
    });

    // Desktop-side approval resolution event removes pending approval badge immediately
    host.pushEvent({
      seq: ++host.seq,
      epoch: host.epoch,
      event: 'mobile.approval.changed',
      payload: {
        action: 'resolved',
        approval: {
          ...host.pendingApprovals[0]!,
          status: 'resolved',
          decision: 'allow_once',
          resolvedAt: nowUnixSecs(),
        },
        pendingCount: 0,
      },
    });

    await vi.waitFor(() => {
      expect(useFlintMobileStore.getState().pendingApprovals).toHaveLength(0);
      expect(useFlintMobileStore.getState().recentResolvedApprovals).toHaveLength(1);
    });

    // Fetch job detail & dismiss alert
    const detail = await useFlintMobileStore.getState().fetchJobDetail('bg_job', 'j1', 50);
    expect(detail?.logTail).toEqual(['compiling...', 'all tests passed']);
    expect(useFlintMobileStore.getState().jobDetailsByKey[jobDetailKey('bg_job', 'j1')]).toBeDefined();

    const dismissed = await useFlintMobileStore
      .getState()
      .dismissAlert({ alertId: 'al_1' });
    expect(dismissed).toBe(true);
    expect(useFlintMobileStore.getState().cockpit?.alerts).toHaveLength(0);
  });

  it('triggers reconnect when NetInfo switches onto Wi-Fi while on Relay', () => {
    const reconnectSpy = vi.fn(async () => {});
    useConnectionStore.setState({
      activeHostId: 'host_1',
      isDemoMode: false,
      connectionState: 'connected_relay',
      networkType: 'cellular',
      networkConnected: true,
      reconnectNow: reconnectSpy,
    });

    useConnectionStore.getState().handleNetworkChange(true, 'wifi');
    expect(reconnectSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers gracefully from corrupted identity and paired host payloads in secure storage', async () => {
    const corruptedStorage = createMemoryStorage({
      flint_mobile_identity_v1: '{broken-json',
      flint_mobile_hosts_v1: JSON.stringify([
        { hostId: '', hostName: 'Bad', hostX25519: 'x', endpoints: { lan: [] } },
        {
          hostId: 'valid_host',
          hostName: 'Good-PC',
          hostX25519: 'x25519_ok',
          endpoints: { lan: ['ws://192.0.2.10:18790/mobile/v1'], relay: null },
        },
      ]),
    });
    const persistence = new MobileSecurePersistence(corruptedStorage);

    const regenerated = await persistence.loadOrCreateIdentity();
    expect(regenerated.deviceId.length).toBeGreaterThan(20);
    const reloaded = await persistence.loadOrCreateIdentity();
    expect(reloaded.deviceId).toBe(regenerated.deviceId);

    const hosts = await persistence.loadPairedHosts();
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.hostId).toBe('valid_host');

    const brokenHostsStorage = createMemoryStorage({
      flint_mobile_hosts_v1: 'not-valid-json',
    });
    const brokenPersistence = new MobileSecurePersistence(brokenHostsStorage);
    expect(await brokenPersistence.loadPairedHosts()).toEqual([]);
  });

  it('rolls back optimistic user turn when sendMessage fails and preserves live deltas during loadMoreHistory', async () => {
    const persistence = new MobileSecurePersistence(createMemoryStorage());
    configureConnectionStoreDeps({
      persistence,
      clientFactory: (identity) =>
        new FlintMobileClient({
          identity,
          webSocketFactory: createNodeWsFactory(),
          autoReconnect: false,
        }),
    });

    const qrUri = await host.getQrUri();
    await useConnectionStore.getState().pairByQrUri(qrUri, 'Rollback-Test-Phone');

    // Simulate loadMoreHistory racing with a live incoming delta
    useFlintMobileStore.setState((state) => ({
      hasMoreBySession: { ...state.hasMoreBySession, sess_chief: true },
    }));
    const loadPromise = useFlintMobileStore.getState().loadMoreHistory('chief', 'sess_chief');
    useFlintMobileStore.getState().handleMobileEvent({
      seq: 99,
      epoch: host.epoch,
      event: 'mobile.chat.delta',
      payload: {
        assistantId: 'chief',
        sessionId: 'sess_chief',
        turnId: 't_live_during_load',
        channel: 'text',
        delta: 'live-chunk',
      },
    });
    await loadPromise;
    const turnsAfterLoad = useFlintMobileStore.getState().turnsBySession['sess_chief'] ?? [];
    expect(turnsAfterLoad.some((t) => t.turnId === 't_live_during_load' && t.content === 'live-chunk')).toBe(
      true,
    );

    // Close host to force sendMessage failure -> optimistic turn must be rolled back
    const countBeforeFail = (useFlintMobileStore.getState().turnsBySession['sess_chief'] ?? []).length;
    await host.close();
    await vi.waitFor(() => {
      expect(useConnectionStore.getState().connectionState).toBe('disconnected');
    });

    await useFlintMobileStore.getState().sendMessage('This will fail to deliver');
    const turnsAfterFail = useFlintMobileStore.getState().turnsBySession['sess_chief'] ?? [];
    expect(turnsAfterFail.length).toBe(countBeforeFail);
    expect(useFlintMobileStore.getState().sendingChat).toBe(false);
    expect(useFlintMobileStore.getState().lastError).toBeTruthy();
  });

  it('sorts Chief assistant first regardless of updatedAt order', () => {
    const sorted = sortAssistantsWithChiefFirst([
      { assistantId: 'a1', name: 'Worker A', updatedAt: 500 },
      { assistantId: 'chief', name: 'Chief', role: 'chief', updatedAt: 10 },
      { assistantId: 'a2', name: 'Worker B', updatedAt: 300 },
    ]);
    expect(sorted.map((a) => a.assistantId)).toEqual(['chief', 'a1', 'a2']);
  });
});
