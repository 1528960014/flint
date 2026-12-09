import { getDesktopHostBridge } from './hostBridge';
import type {
  DaemonConnectionState,
  DaemonReadyEventPayload,
  DaemonStatusEventPayload,
  DesktopHostBridge,
  EventStreamLaggedPayload,
} from './types/common';

export type HostEventListener<T = unknown> = (payload: T) => void;
export type ConnectionStateListener = (
  state: DaemonConnectionState,
  detail: DaemonStatusEventPayload | null,
) => void;

const VALID_STATES = new Set<DaemonConnectionState>([
  'stopped',
  'starting',
  'ready',
  'disconnected',
  'recovering',
]);

export interface DaemonEventStreamOptions {
  getBridge?: () => DesktopHostBridge | null;
  initialState?: DaemonConnectionState;
}

export class DaemonEventStream {
  private readonly getBridge: () => DesktopHostBridge | null;
  private state: DaemonConnectionState;
  private lastStatusDetail: DaemonStatusEventPayload | null = null;
  private lastReadyInfo: DaemonReadyEventPayload | null = null;
  private readonly stateListeners = new Set<ConnectionStateListener>();
  private readonly laggedListeners = new Set<HostEventListener<EventStreamLaggedPayload>>();
  private readonly bridgeCleanups: Array<() => void> = [];
  private attached = false;

  constructor(options: DaemonEventStreamOptions = {}) {
    this.getBridge = options.getBridge ?? getDesktopHostBridge;
    this.state = options.initialState ?? 'ready';
  }

  getConnectionState(): DaemonConnectionState {
    return this.state;
  }

  getLastStatusDetail(): DaemonStatusEventPayload | null {
    return this.lastStatusDetail;
  }

  getLastReadyInfo(): DaemonReadyEventPayload | null {
    return this.lastReadyInfo;
  }

  attach(): () => void {
    if (this.attached) {
      return () => this.detach();
    }
    const bridge = this.getBridge();
    if (!bridge) {
      return () => {};
    }
    this.attached = true;

    this.bridgeCleanups.push(
      bridge.transport.listen('flint://daemon-status', payload => {
        const rec = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
        const rawState = typeof rec?.state === 'string' ? (rec.state as DaemonConnectionState) : null;
        if (!rawState || !VALID_STATES.has(rawState)) return;
        const normalized: DaemonStatusEventPayload = {
          state: rawState,
          detail: typeof rec?.detail === 'string' ? rec.detail : null,
          attempt: typeof rec?.attempt === 'number' ? rec.attempt : 0,
        };
        this.transitionState(rawState, normalized);
      }),
    );

    this.bridgeCleanups.push(
      bridge.transport.listen('flint://daemon-ready', payload => {
        if (payload && typeof payload === 'object') {
          this.lastReadyInfo = payload as DaemonReadyEventPayload;
        }
        this.transitionState('ready', { state: 'ready', detail: null, attempt: 0 });
      }),
    );

    this.bridgeCleanups.push(
      bridge.transport.listen('flint://daemon-shutdown', () => {
        this.transitionState('stopped', { state: 'stopped', detail: 'shutdown', attempt: 0 });
      }),
    );

    this.bridgeCleanups.push(
      bridge.transport.listen('flint://event-stream-lagged', payload => {
        const normalized: EventStreamLaggedPayload =
          payload && typeof payload === 'object' ? (payload as EventStreamLaggedPayload) : {};
        for (const listener of [...this.laggedListeners]) {
          listener(normalized);
        }
      }),
    );

    return () => this.detach();
  }

  detach(): void {
    while (this.bridgeCleanups.length > 0) {
      const cleanup = this.bridgeCleanups.pop();
      cleanup?.();
    }
    this.attached = false;
  }

  /** Exposed for deterministic unit tests and explicit reconnect hooks. */
  setConnectionState(
    nextState: DaemonConnectionState,
    detail: DaemonStatusEventPayload | null = null,
  ): void {
    this.transitionState(nextState, detail);
  }

  onStateChange(listener: ConnectionStateListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onLagged(listener: HostEventListener<EventStreamLaggedPayload>): () => void {
    this.laggedListeners.add(listener);
    return () => {
      this.laggedListeners.delete(listener);
    };
  }

  listen<T = unknown>(event: string, listener: HostEventListener<T>): () => void {
    const bridge = this.getBridge();
    if (!bridge) {
      return () => {};
    }
    return bridge.transport.listen(event, payload => {
      listener(payload as T);
    });
  }

  async emit(event: string, payload?: unknown): Promise<void> {
    const bridge = this.getBridge();
    if (!bridge) return;
    await bridge.transport.emit(event, payload);
  }

  private transitionState(
    nextState: DaemonConnectionState,
    detail: DaemonStatusEventPayload | null,
  ): void {
    this.state = nextState;
    this.lastStatusDetail = detail;
    for (const listener of [...this.stateListeners]) {
      listener(nextState, detail);
    }
  }
}

export const daemonEventStream = new DaemonEventStream();
