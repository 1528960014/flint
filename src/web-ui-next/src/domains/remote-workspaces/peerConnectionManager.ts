import type { PeerApi } from '@/daemon-sdk/domains/remote-workspaces/peer';
import { PeerError } from '@/daemon-sdk/domains/remote-workspaces/peerWire';
import type { PeerConnectionState, PeerHealth } from './peerTypes';

type ControlApi = Pick<PeerApi, 'ping' | 'attach' | 'detach'>;
const KEEPALIVE_MS = 5_000;
const BACKOFF_MS = [500, 1_000, 2_000, 4_000] as const;

interface Epoch {
  deviceId: string;
  controllerId: string;
  life: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  hostKind: PeerConnectionState['hostKind'];
  failures: number;
  wasReady: boolean;
  needsDetach: boolean;
  resolve: () => void;
  reject: (reason: PeerError) => void;
}

export class PeerConnectionManager {
  private current: Epoch | null = null;
  // Control RPCs aren't abortable or epoch-addressed on the host. A new attach
  // must wait for that device's old attach AND its compensating detach.
  private readonly mutations = new Map<string, Promise<void>>();

  constructor(
    private readonly api: ControlApi,
    private readonly publish: (state: PeerConnectionState | null) => void,
  ) {}

  connect(deviceId: string, controllerId: string): Promise<void> {
    const previous = this.current;
    return new Promise<void>((resolve, reject) => {
      const epoch: Epoch = {
        deviceId, controllerId, resolve, reject, life: new AbortController(),
        hostKind: null, failures: 0, wasReady: false, needsDetach: false,
      };
      this.current = epoch;
      if (previous) void this.release(previous).catch(() => {});
      this.report(epoch, 'connecting');
      void this.probe(epoch, false);
    });
  }

  disconnect(): Promise<void> {
    const epoch = this.current;
    this.current = null;
    const released = epoch ? this.release(epoch) : Promise.resolve();
    this.publish(null);
    return released;
  }

  private serialize(deviceId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.mutations.get(deviceId) ?? Promise.resolve();
    const result = previous.then(operation);
    const tail = result.then(() => {}, () => {});
    this.mutations.set(deviceId, tail);
    void tail.then(() => {
      if (this.mutations.get(deviceId) === tail) this.mutations.delete(deviceId);
    });
    return result;
  }

  private release(epoch: Epoch, reason = new PeerError('aborted')): Promise<void> {
    clearTimeout(epoch.timer);
    epoch.reject(reason);
    const confirmedOrUncertain = epoch.needsDetach;
    const cleanup = this.serialize(epoch.deviceId, async () => {
      if (epoch.needsDetach) await this.api.detach(epoch.deviceId, epoch.controllerId);
    });
    epoch.life.abort();
    // No confirmed attachment yet: cancellation needn't wait on a late RPC.
    // Its cleanup is already ordered before any subsequent same-device attach.
    if (confirmedOrUncertain) return cleanup;
    void cleanup.catch(() => {});
    return Promise.resolve();
  }

  private report(epoch: Epoch, health: PeerHealth): void {
    const { deviceId, failures, hostKind } = epoch;
    this.publish({ deviceId, failures, hostKind, health });
  }

  private schedule(epoch: Epoch, delay: number, keepalive: boolean): void {
    if (this.current === epoch) {
      epoch.timer = setTimeout(() => { void this.probe(epoch, keepalive); }, delay);
    }
  }

  private fail(epoch: Epoch, reason: PeerError): void {
    this.current = null;
    void this.release(epoch, reason).catch(() => {});
    this.report(epoch, reason.kind === 'refused' || reason.kind === 'auth' ? 'refused' : 'unavailable');
  }

  private retry(epoch: Epoch, health: 'starting' | 'reconnecting', reason: PeerError): void {
    const delay = BACKOFF_MS[epoch.failures++];
    if (delay === undefined) {
      this.fail(epoch, reason);
      return;
    }
    this.report(epoch, health);
    this.schedule(epoch, delay, false);
  }

  private async probe(epoch: Epoch, keepalive: boolean): Promise<void> {
    if (this.current !== epoch) return;
    const { deviceId, controllerId } = epoch;
    try {
      const pong = await this.api.ping(deviceId, controllerId, epoch.life.signal);
      if (this.current !== epoch) return;
      epoch.hostKind = pong.hostKind;
      if (!pong.uiReady) {
        this.retry(epoch, 'starting', new PeerError('unconfirmed'));
        return;
      }
      if (keepalive && pong.callerAttached === false) {
        this.retry(epoch, 'reconnecting', new PeerError('offline'));
        return;
      }
      if (!keepalive) {
        await this.serialize(deviceId, async () => {
          if (this.current !== epoch) return;
          try {
            await this.api.attach(deviceId, controllerId);
            epoch.needsDetach = true;
          } catch (error) {
            // A missing acknowledgement is not proof the host didn't attach.
            if (!(error instanceof PeerError && error.kind === 'refused')) epoch.needsDetach = true;
            throw error;
          }
        });
        if (this.current !== epoch) return;
        epoch.wasReady = true;
        epoch.failures = 0;
        this.report(epoch, 'ready');
        epoch.resolve();
      }
      this.schedule(epoch, KEEPALIVE_MS, true);
    } catch (error) {
      if (this.current !== epoch) return;
      const reason = error instanceof PeerError ? error : new PeerError('failed');
      if (epoch.wasReady && reason.kind === 'offline') {
        this.retry(epoch, 'reconnecting', reason);
      } else {
        epoch.failures++;
        this.fail(epoch, reason);
      }
    }
  }
}
