import { create } from 'zustand';
import type {
  DeviceIdentity,
  MobileConnectionState,
  PairedHostRecord,
  TransportRoute,
} from '@flint/mobile-sdk';
import { DEMO_HOST_RECORD, DemoMobileClient } from '../demo/demoClient';
import {
  defaultMobilePersistence,
  type MobileSecurePersistence,
} from '../storage/secureStore';
import {
  createDefaultMobileClient,
  type MobileClientFactory,
  type MobileClientLike,
} from './clientAdapter';
import { useFlintMobileStore } from './useFlintMobileStore';

export interface ConnectionStoreDependencies {
  persistence: MobileSecurePersistence;
  clientFactory: MobileClientFactory;
}

let deps: ConnectionStoreDependencies = {
  persistence: defaultMobilePersistence,
  clientFactory: createDefaultMobileClient,
};

export function configureConnectionStoreDeps(
  overrides: Partial<ConnectionStoreDependencies>,
): void {
  deps = { ...deps, ...overrides };
}

export function resetConnectionStoreDeps(): void {
  deps = {
    persistence: defaultMobilePersistence,
    clientFactory: createDefaultMobileClient,
  };
}

export interface ConnectionStoreState {
  initialized: boolean;
  identity: DeviceIdentity | null;
  deviceName: string;
  hosts: PairedHostRecord[];
  activeHostId: string | null;
  connectionState: MobileConnectionState;
  activeRoute: TransportRoute | null;
  peerOnline: boolean | null;
  isDemoMode: boolean;
  networkType: string;
  networkConnected: boolean;
  lastError: string | null;

  bootstrap: () => Promise<void>;
  pairByQrUri: (qrUri: string, customDeviceName?: string) => Promise<PairedHostRecord>;
  connectToHost: (hostId: string) => Promise<void>;
  reconnectNow: () => Promise<void>;
  removeHost: (hostId: string) => Promise<void>;
  setDeviceName: (name: string) => Promise<void>;
  disconnect: () => void;
  enterDemoMode: () => Promise<void>;
  exitDemoMode: () => Promise<void>;
  handleNetworkChange: (isConnected: boolean, networkType: string) => void;
  clearError: () => void;
}

let currentClient: MobileClientLike | null = null;
let clientCleanups: Array<() => void> = [];
let connectionOpSeq = 0;

function teardownCurrentClient(): void {
  for (const fn of clientCleanups) fn();
  clientCleanups = [];
  useFlintMobileStore.getState().detachClient();
  if (currentClient) {
    currentClient.disconnect();
    currentClient = null;
  }
}

export const useConnectionStore = create<ConnectionStoreState>((set, get) => {
  function bindClient(client: MobileClientLike): void {
    teardownCurrentClient();
    currentClient = client;
    useFlintMobileStore.getState().attachClient(client);

    clientCleanups.push(
      client.onStateChange((connectionState) => {
        if (currentClient !== client) return;
        set({
          connectionState,
          activeRoute: client.getActiveRoute(),
        });
      }),
      client.onPeerStatus((status) => {
        if (currentClient !== client) return;
        set({ peerOnline: status.online });
      }),
      client.onError((err) => {
        if (currentClient !== client) return;
        set({ lastError: err.message });
      }),
    );
  }
  return {
    initialized: false,
    identity: null,
    deviceName: 'Flint Android',
    hosts: [],
    activeHostId: null,
    connectionState: 'disconnected',
    activeRoute: null,
    peerOnline: null,
    isDemoMode: false,
    networkType: 'unknown',
    networkConnected: true,
    lastError: null,

    clearError() {
      set({ lastError: null });
    },

    async bootstrap() {
      if (get().initialized) return;
      try {
        const [identity, hosts, savedActiveId, deviceName] = await Promise.all([
          deps.persistence.loadOrCreateIdentity(),
          deps.persistence.loadPairedHosts(),
          deps.persistence.loadActiveHostId(),
          deps.persistence.loadDeviceName('Flint Android'),
        ]);

        const activeHostId =
          savedActiveId && hosts.some((h) => h.hostId === savedActiveId)
            ? savedActiveId
            : (hosts[0]?.hostId ?? null);

        set({
          initialized: true,
          identity,
          hosts,
          activeHostId,
          deviceName,
          lastError: null,
        });

        if (activeHostId) {
          await get().connectToHost(activeHostId);
        }
      } catch (err) {
        set({
          initialized: true,
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    async pairByQrUri(qrUri, customDeviceName) {
      const opSeq = ++connectionOpSeq;
      let identity = get().identity;
      if (!identity) {
        identity = await deps.persistence.loadOrCreateIdentity();
        if (opSeq !== connectionOpSeq) {
          throw new Error('配对操作已被新的连接请求取消');
        }
        set({ identity });
      }

      const deviceName = customDeviceName?.trim() || get().deviceName || 'Flint Android';
      if (customDeviceName && customDeviceName.trim().length > 0) {
        await deps.persistence.saveDeviceName(deviceName);
        if (opSeq !== connectionOpSeq) {
          throw new Error('配对操作已被新的连接请求取消');
        }
        set({ deviceName });
      }

      set({ lastError: null, isDemoMode: false, connectionState: 'pairing' });

      const client = deps.clientFactory(identity);
      bindClient(client);

      try {
        const paired = await client.pair(qrUri, deviceName);
        if (opSeq !== connectionOpSeq || currentClient !== client) {
          client.disconnect();
          throw new Error('配对操作已被新的连接请求取消');
        }
        const hosts = await deps.persistence.upsertPairedHost(paired);
        await deps.persistence.saveActiveHostId(paired.hostId);
        if (opSeq !== connectionOpSeq || currentClient !== client) {
          throw new Error('配对操作已被新的连接请求取消');
        }

        set({
          hosts,
          activeHostId: paired.hostId,
          connectionState: client.getState(),
          activeRoute: client.getActiveRoute(),
          peerOnline: true,
          isDemoMode: false,
          lastError: null,
        });

        await useFlintMobileStore.getState().hydrateAll();
        return paired;
      } catch (err) {
        if (currentClient === client) {
          teardownCurrentClient();
          const message = err instanceof Error ? err.message : String(err);
          set({
            connectionState: 'disconnected',
            activeRoute: null,
            lastError: message,
          });
        } else {
          client.disconnect();
        }
        throw err;
      }
    },

    async connectToHost(hostId) {
      const opSeq = ++connectionOpSeq;
      const host = get().hosts.find((h) => h.hostId === hostId);
      if (!host) {
        set({ lastError: '找不到目标主机记录' });
        return;
      }

      let identity = get().identity;
      if (!identity) {
        identity = await deps.persistence.loadOrCreateIdentity();
        if (opSeq !== connectionOpSeq) return;
        set({ identity });
      }

      await deps.persistence.saveActiveHostId(host.hostId);
      if (opSeq !== connectionOpSeq) return;
      useFlintMobileStore.getState().resetAll();
      set({
        activeHostId: host.hostId,
        isDemoMode: false,
        connectionState: 'connecting',
        activeRoute: null,
        lastError: null,
      });

      const client = deps.clientFactory(identity);
      bindClient(client);

      try {
        const route = await client.connect(host);
        if (opSeq !== connectionOpSeq || currentClient !== client) {
          client.disconnect();
          return;
        }
        set({
          connectionState: client.getState(),
          activeRoute: route,
          peerOnline: true,
          lastError: null,
        });
        await useFlintMobileStore.getState().hydrateAll();
      } catch (err) {
        if (currentClient === client) {
          teardownCurrentClient();
          const message = err instanceof Error ? err.message : String(err);
          set({
            connectionState: 'disconnected',
            activeRoute: null,
            lastError: message,
          });
        } else {
          client.disconnect();
        }
      }
    },

    async reconnectNow() {
      const { isDemoMode, activeHostId } = get();
      if (isDemoMode) return;
      if (!activeHostId) return;
      await get().connectToHost(activeHostId);
    },

    async removeHost(hostId) {
      const wasActive = get().activeHostId === hostId;
      if (wasActive) {
        connectionOpSeq++;
        teardownCurrentClient();
        useFlintMobileStore.getState().resetAll();
      }

      const hosts = await deps.persistence.removePairedHost(hostId);
      const nextActiveId = wasActive ? (hosts[0]?.hostId ?? null) : get().activeHostId;
      await deps.persistence.saveActiveHostId(nextActiveId);

      set({
        hosts,
        activeHostId: nextActiveId,
        connectionState: wasActive ? 'disconnected' : get().connectionState,
        activeRoute: wasActive ? null : get().activeRoute,
      });

      if (wasActive && nextActiveId) {
        await get().connectToHost(nextActiveId);
      }
    },

    async setDeviceName(name) {
      const trimmed = name.trim();
      if (!trimmed) return;
      await deps.persistence.saveDeviceName(trimmed);
      set({ deviceName: trimmed });
    },

    disconnect() {
      connectionOpSeq++;
      teardownCurrentClient();
      set({
        connectionState: 'disconnected',
        activeRoute: null,
        peerOnline: null,
        isDemoMode: false,
      });
    },

    async enterDemoMode() {
      const opSeq = ++connectionOpSeq;
      teardownCurrentClient();
      useFlintMobileStore.getState().resetAll();
      const demoClient = new DemoMobileClient();
      bindClient(demoClient);
      await demoClient.connect();
      if (opSeq !== connectionOpSeq || currentClient !== demoClient) {
        demoClient.disconnect();
        return;
      }
      set({
        isDemoMode: true,
        connectionState: 'connected_lan',
        activeRoute: 'lan',
        peerOnline: true,
        lastError: null,
      });
      await useFlintMobileStore.getState().hydrateAll();
    },

    async exitDemoMode() {
      if (!get().isDemoMode) return;
      connectionOpSeq++;
      teardownCurrentClient();
      useFlintMobileStore.getState().resetAll();
      set({
        isDemoMode: false,
        connectionState: 'disconnected',
        activeRoute: null,
        peerOnline: null,
      });
      const activeHostId = get().activeHostId;
      if (activeHostId) {
        await get().connectToHost(activeHostId);
      }
    },

    handleNetworkChange(isConnected, networkType) {
      const prevType = get().networkType;
      const prevConnected = get().networkConnected;
      set({ networkConnected: isConnected, networkType });

      if (get().isDemoMode || !get().activeHostId || !isConnected) {
        return;
      }

      // Re-probe LAN immediately when network comes back online, or when switching onto Wi-Fi from Relay/cellular
      const cameOnline = !prevConnected && isConnected;
      const switchedToWifiOnRelay =
        networkType === 'wifi' &&
        prevType !== 'wifi' &&
        get().connectionState !== 'connected_lan';
      const switchedNetworkWhileDisconnected =
        networkType !== prevType && get().connectionState === 'disconnected';

      if (cameOnline || switchedToWifiOnRelay || switchedNetworkWhileDisconnected) {
        void get().reconnectNow();
      }
    },
  };
});

export function getActiveHostRecord(state: ConnectionStoreState): PairedHostRecord | null {
  if (state.isDemoMode) return DEMO_HOST_RECORD;
  if (!state.activeHostId) return null;
  return state.hosts.find((h) => h.hostId === state.activeHostId) ?? null;
}
