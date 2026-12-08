import { elapsedMs, nowMs } from '@/shared/utils/timing';
import { createLogger } from '@/shared/utils/logger';
import { getActiveSurfaceDeviceId, isSurfaceScopedEvent, routeSurfaceEvent } from '@/infrastructure/peer-device/deviceSurfaceRouting';
import { getActiveSurfaceScope, surfaceIdForDevice } from '@/infrastructure/peer-device/deviceSurface';
import { markRuntimeSessionProjectionStale, routeRuntimeSessionEvent } from '@/infrastructure/peer-device/runtimeSessionEventGate';
import { getDesktopHostBridge, type DesktopHostUnlisten, type FlintDesktopHostBridge } from '@/infrastructure/desktop-host';
import { ITransportAdapter, type TransportRequestTiming } from './base';
import { isExpectedTauriRequestError } from './expectedErrors';
import { sanitizeErrorForLog } from '../logSanitizer';

const log = createLogger('ElectronAdapter');

interface SharedElectronEventListener {
  subscriptions: Set<ElectronEventSubscription>;
  unlistenFn: DesktopHostUnlisten | null;
  registrationPromise: Promise<void> | null;
  closed: boolean;
}

interface ElectronEventSubscription {
  owner: ElectronTransportAdapter;
  bridge: FlintDesktopHostBridge;
  event: string;
  callback: (data: unknown) => void;
  listener: SharedElectronEventListener;
  active: boolean;
}

// Mirror TauriTransportAdapter: route each host event once before fan-out so
// positioned Session events never advance cursors once per adapter. Scoped per
// bridge instance so explicit/test bridges never collide.
const sharedElectronEventListenersByBridge = new WeakMap<
  FlintDesktopHostBridge,
  Map<string, SharedElectronEventListener>
>();

function getSharedElectronEventListeners(
  bridge: FlintDesktopHostBridge,
): Map<string, SharedElectronEventListener> {
  let listeners = sharedElectronEventListenersByBridge.get(bridge);
  if (!listeners) {
    listeners = new Map();
    sharedElectronEventListenersByBridge.set(bridge, listeners);
  }
  return listeners;
}

function closeSharedElectronEventListener(
  sharedListeners: Map<string, SharedElectronEventListener>,
  event: string,
  shared: SharedElectronEventListener,
): void {
  if (shared.closed) {
    return;
  }
  shared.closed = true;
  if (sharedListeners.get(event) === shared) {
    sharedListeners.delete(event);
  }
  if (shared.unlistenFn) {
    try {
      shared.unlistenFn();
    } catch (error) {
      log.error('Error while unlistening', sanitizeErrorForLog(error));
    }
    shared.unlistenFn = null;
  }
}

function registerSharedElectronEventListener(
  bridge: FlintDesktopHostBridge,
  sharedListeners: Map<string, SharedElectronEventListener>,
  event: string,
  shared: SharedElectronEventListener,
): Promise<void> {
  const handleEvent = (rawPayload: unknown): void => {
    if (shared.closed) {
      return;
    }

    const subscriptions = [...shared.subscriptions];
    const route = routeSurfaceEvent(event, rawPayload);
    if (!route.deliver) {
      return;
    }

    const sourceSurfaceId = surfaceIdForDevice(route.sourceDeviceId);
    const scope = getActiveSurfaceScope();
    routeRuntimeSessionEvent(
      sourceSurfaceId,
      event,
      route.payload,
      payload => {
        const currentSubscriptions = subscriptions.filter(subscription => shared.subscriptions.has(subscription));
        if (
          !scope.isCurrent() ||
          (isSurfaceScopedEvent(event) && getActiveSurfaceDeviceId() !== route.sourceDeviceId) ||
          shared.closed ||
          currentSubscriptions.length === 0
        ) {
          const sessionId = (payload as { sessionId?: unknown } | null)?.sessionId;
          if (typeof sessionId === 'string') {
            markRuntimeSessionProjectionStale(sourceSurfaceId, sessionId);
          }
          return;
        }
        for (const subscription of currentSubscriptions) {
          try {
            subscription.callback(payload);
          } catch (error) {
            log.error('Error in event listener callback', {
              event,
              error: sanitizeErrorForLog(error),
            });
          }
        }
      },
    );
  };

  const registration = Promise.resolve()
    .then(() => bridge.transport.listen(event, handleEvent))
    .then(unlisten => {
      if (shared.closed || sharedListeners.get(event) !== shared) {
        unlisten();
      } else {
        shared.unlistenFn = unlisten;
      }
    })
    .catch(error => {
      log.error('Failed to listen event', { event, error: sanitizeErrorForLog(error) });
      if (sharedListeners.get(event) === shared) {
        sharedListeners.delete(event);
      }
      shared.closed = true;
      for (const subscription of [...shared.subscriptions]) {
        subscription.active = false;
        shared.subscriptions.delete(subscription);
        subscription.owner.detachFailedSubscription(subscription);
      }
    })
    .finally(() => {
      if (shared.registrationPromise === registration) {
        shared.registrationPromise = null;
      }
    });

  shared.registrationPromise = registration;
  return registration;
}

export class ElectronTransportAdapter implements ITransportAdapter {
  private connected = false;
  private shuttingDown = false;
  private lastLoggedDegradedState: string | null = null;
  private listenerRegistrationPromises = new Set<Promise<void>>();
  private eventSubscriptions = new Set<ElectronEventSubscription>();
  private readonly explicitBridge?: FlintDesktopHostBridge;

  constructor(bridge?: FlintDesktopHostBridge) {
    this.explicitBridge = bridge;
  }

  private resolveBridge(): FlintDesktopHostBridge {
    const bridge = this.explicitBridge ?? getDesktopHostBridge();
    if (!bridge) {
      throw new Error('Electron desktop host bridge (__FLINT_DESKTOP_HOST__) is not available.');
    }
    return bridge;
  }

  supportsSearchStreamEvents(): boolean {
    return true;
  }

  private daemonStatusUnlisten: (() => void) | null = null;

  async connect(): Promise<void> {
    this.resolveBridge();
    this.connected = true;
    if (!this.daemonStatusUnlisten) {
      this.daemonStatusUnlisten = this.listen<{ state?: string; quitting?: boolean }>(
        'flint://daemon-status',
        payload => {
          const state = payload?.state;
          if (payload?.quitting) {
            this.shuttingDown = true;
            this.connected = false;
            return;
          }
          if (state === 'disconnected' || state === 'stopped' || state === 'recovering') {
            this.connected = false;
            if (!this.shuttingDown && this.lastLoggedDegradedState !== state) {
              this.lastLoggedDegradedState = state;
              log.warn('Flint daemon connection state degraded', { state });
            }
          } else if (state === 'ready') {
            this.shuttingDown = false;
            this.connected = true;
            if (this.lastLoggedDegradedState !== null) {
              this.lastLoggedDegradedState = null;
              log.info('Flint daemon connection recovered');
            }
          }
        },
      );
    }
  }

  async request<T>(action: string, params?: Record<string, unknown>, timing?: TransportRequestTiming): Promise<T> {
    const transportStartedAt = nowMs();
    if (!this.connected) {
      await this.connect();
    }

    const adapterInitStartedAt = nowMs();
    const bridge = this.resolveBridge();
    if (timing) {
      timing.adapterInitDurationMs = elapsedMs(adapterInitStartedAt);
    }

    try {
      const invokeStartedAt = nowMs();
      try {
        const result = params !== undefined
          ? await bridge.transport.invoke<T>(action, params)
          : await bridge.transport.invoke<T>(action);
        if (timing) {
          timing.invokeDurationMs = elapsedMs(invokeStartedAt);
          timing.transportDurationMs = elapsedMs(transportStartedAt);
        }
        return result;
      } catch (error) {
        if (timing) {
          timing.invokeDurationMs = elapsedMs(invokeStartedAt);
        }
        throw error;
      }
    } catch (error) {
      if (timing) {
        timing.transportDurationMs = elapsedMs(transportStartedAt);
      }
      const errMessage = error instanceof Error ? error.message : String(error ?? '');
      const isExpectedShutdownError =
        this.shuttingDown &&
        /flint-daemon is (?:shutting down|not running)|flint-daemon stdin is closed/i.test(errMessage);
      if (!isExpectedShutdownError && !isExpectedTauriRequestError(action, params, error)) {
        log.error('Request failed', { action, error: sanitizeErrorForLog(error) });
      }
      throw error;
    }
  }

  listen<T>(event: string, callback: (data: T) => void): () => void {
    const bridge = this.resolveBridge();
    const sharedListeners = getSharedElectronEventListeners(bridge);
    let shared = sharedListeners.get(event);
    let needsRegistration = false;
    if (!shared) {
      shared = {
        subscriptions: new Set(),
        unlistenFn: null,
        registrationPromise: null,
        closed: false,
      };
      sharedListeners.set(event, shared);
      needsRegistration = true;
    }

    const subscription: ElectronEventSubscription = {
      owner: this,
      bridge,
      event,
      callback: callback as (data: unknown) => void,
      listener: shared,
      active: true,
    };
    shared.subscriptions.add(subscription);
    this.eventSubscriptions.add(subscription);

    const registration = needsRegistration
      ? registerSharedElectronEventListener(bridge, sharedListeners, event, shared)
      : shared.registrationPromise;
    if (registration) {
      this.trackListenerRegistration(registration);
    }

    return () => this.removeEventSubscription(subscription);
  }

  /** @internal */
  detachFailedSubscription(subscription: ElectronEventSubscription): void {
    this.eventSubscriptions.delete(subscription);
  }

  private trackListenerRegistration(registration: Promise<void>): void {
    this.listenerRegistrationPromises.add(registration);
    void registration.finally(() => {
      this.listenerRegistrationPromises.delete(registration);
    });
  }

  private removeEventSubscription(subscription: ElectronEventSubscription): void {
    if (!subscription.active || subscription.owner !== this) {
      return;
    }
    subscription.active = false;
    subscription.listener.subscriptions.delete(subscription);
    this.eventSubscriptions.delete(subscription);
    if (subscription.listener.subscriptions.size === 0) {
      closeSharedElectronEventListener(
        getSharedElectronEventListeners(subscription.bridge),
        subscription.event,
        subscription.listener,
      );
    }
  }

  async disconnect(): Promise<void> {
    this.daemonStatusUnlisten = null;
    for (const subscription of [...this.eventSubscriptions]) {
      this.removeEventSubscription(subscription);
    }
    this.connected = false;
  }

  isConnected(): boolean {
    return this.connected;
  }

  async waitForListenerRegistrations(): Promise<void> {
    while (this.listenerRegistrationPromises.size > 0) {
      await Promise.allSettled(Array.from(this.listenerRegistrationPromises));
    }
  }
}
