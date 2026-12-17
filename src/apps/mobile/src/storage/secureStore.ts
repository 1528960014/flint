import {
  exportDeviceIdentity,
  generateDeviceIdentity,
  importDeviceIdentity,
  type DeviceIdentity,
  type PairedHostRecord,
  type SerializedDeviceIdentity,
} from '@flint/mobile-sdk';

export interface KeyValueStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

export const STORAGE_KEYS = {
  IDENTITY: 'flint_mobile_identity_v1',
  PAIRED_HOSTS: 'flint_mobile_hosts_v1',
  ACTIVE_HOST_ID: 'flint_mobile_active_host_v1',
  DEVICE_NAME: 'flint_mobile_device_name_v1',
} as const;

export function createMemoryStorage(initial?: Record<string, string>): KeyValueStorage {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    async getItem(key) {
      return map.get(key) ?? null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async deleteItem(key) {
      map.delete(key);
    },
  };
}

interface ExpoSecureStoreModule {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

/**
 * Lazily binds `expo-secure-store` on React Native devices, falling back to an in-memory
 * store in headless / Vitest environments where native modules do not exist.
 */
export function createExpoSecureStorage(): KeyValueStorage {
  const fallback = createMemoryStorage();
  let cachedModule: ExpoSecureStoreModule | null | undefined;

  async function resolveNative(): Promise<ExpoSecureStoreModule | null> {
    if (cachedModule !== undefined) return cachedModule;
    try {
      const mod = (await import('expo-secure-store')) as unknown as Partial<ExpoSecureStoreModule>;
      if (
        typeof mod.getItemAsync === 'function' &&
        typeof mod.setItemAsync === 'function' &&
        typeof mod.deleteItemAsync === 'function'
      ) {
        cachedModule = mod as ExpoSecureStoreModule;
        return cachedModule;
      }
    } catch {
      // Non-RN runtime (e.g. Vitest node environment)
    }
    cachedModule = null;
    return null;
  }

  return {
    async getItem(key) {
      const native = await resolveNative();
      if (native) {
        try {
          return await native.getItemAsync(key);
        } catch {
          return fallback.getItem(key);
        }
      }
      return fallback.getItem(key);
    },
    async setItem(key, value) {
      const native = await resolveNative();
      if (native) {
        try {
          await native.setItemAsync(key, value);
          return;
        } catch {
          // Fall through to memory fallback if Keystore is unavailable in test host
        }
      }
      await fallback.setItem(key, value);
    },
    async deleteItem(key) {
      const native = await resolveNative();
      if (native) {
        try {
          await native.deleteItemAsync(key);
          return;
        } catch {
          // Fall through
        }
      }
      await fallback.deleteItem(key);
    },
  };
}

export class MobileSecurePersistence {
  constructor(private readonly storage: KeyValueStorage) {}

  async loadOrCreateIdentity(): Promise<DeviceIdentity> {
    const raw = await this.storage.getItem(STORAGE_KEYS.IDENTITY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as SerializedDeviceIdentity;
        return importDeviceIdentity(parsed);
      } catch {
        // Corrupted or truncated keystore payload — regenerate identity safely instead of permanently crashing startup
        await this.storage.deleteItem(STORAGE_KEYS.IDENTITY);
      }
    }
    const fresh = generateDeviceIdentity();
    await this.storage.setItem(
      STORAGE_KEYS.IDENTITY,
      JSON.stringify(exportDeviceIdentity(fresh)),
    );
    return fresh;
  }

  async loadPairedHosts(): Promise<PairedHostRecord[]> {
    const raw = await this.storage.getItem(STORAGE_KEYS.PAIRED_HOSTS);
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidPairedHostRecord);
  }
  async savePairedHosts(hosts: PairedHostRecord[]): Promise<void> {
    await this.storage.setItem(STORAGE_KEYS.PAIRED_HOSTS, JSON.stringify(hosts));
  }

  async upsertPairedHost(host: PairedHostRecord): Promise<PairedHostRecord[]> {
    const existing = await this.loadPairedHosts();
    const filtered = existing.filter((item) => item.hostId !== host.hostId);
    const next = [host, ...filtered];
    await this.savePairedHosts(next);
    return next;
  }

  async removePairedHost(hostId: string): Promise<PairedHostRecord[]> {
    const existing = await this.loadPairedHosts();
    const next = existing.filter((item) => item.hostId !== hostId);
    await this.savePairedHosts(next);
    return next;
  }

  async loadActiveHostId(): Promise<string | null> {
    return this.storage.getItem(STORAGE_KEYS.ACTIVE_HOST_ID);
  }

  async saveActiveHostId(hostId: string | null): Promise<void> {
    if (!hostId) {
      await this.storage.deleteItem(STORAGE_KEYS.ACTIVE_HOST_ID);
      return;
    }
    await this.storage.setItem(STORAGE_KEYS.ACTIVE_HOST_ID, hostId);
  }

  async loadDeviceName(defaultName = 'Flint Android'): Promise<string> {
    const stored = await this.storage.getItem(STORAGE_KEYS.DEVICE_NAME);
    return stored && stored.trim().length > 0 ? stored.trim() : defaultName;
  }

  async saveDeviceName(name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    await this.storage.setItem(STORAGE_KEYS.DEVICE_NAME, trimmed);
  }
}

function isValidPairedHostRecord(value: unknown): value is PairedHostRecord {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  if (
    typeof rec['hostId'] !== 'string' ||
    rec['hostId'].length === 0 ||
    typeof rec['hostName'] !== 'string' ||
    typeof rec['hostX25519'] !== 'string'
  ) {
    return false;
  }
  const ep = rec['endpoints'];
  if (!ep || typeof ep !== 'object') return false;
  const epRec = ep as Record<string, unknown>;
  if (!Array.isArray(epRec['lan']) || !epRec['lan'].every((u) => typeof u === 'string')) {
    return false;
  }
  if (
    epRec['relay'] !== undefined &&
    epRec['relay'] !== null &&
    typeof epRec['relay'] !== 'string'
  ) {
    return false;
  }
  return true;
}

export const defaultMobilePersistence = new MobileSecurePersistence(
  createExpoSecureStorage(),
);
