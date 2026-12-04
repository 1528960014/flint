import { z } from 'zod';
import { getControllerStorage, isFlintModuleId } from './moduleRegistry';

export type FlintPluginJson = string | number | boolean | null | FlintPluginJson[] | { [key: string]: FlintPluginJson };
export const FLINT_PLUGIN_STORAGE_QUOTA = 32 * 1024;
const json = z.json();
const jsonValues = z.record(z.string(), json);
type StorageBackend = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const encoder = new TextEncoder();
const storagePrefix = 'flint:plugin-private:v1:';
const bytes = (value: string) => encoder.encode(value).length;

export class FlintPluginStorageError extends Error {
  constructor(readonly reason: 'quota' | 'invalid' | 'unavailable', readonly cause?: unknown) {
    super(`Plugin storage: ${reason}`);
  }
}

/** Each instance has exactly one namespace; no method accepts another plugin ID. */
export class FlintPluginStorage {
  readonly #namespace: string;

  constructor(
    pluginId: string,
    private readonly backend: StorageBackend | undefined = getControllerStorage(),
    readonly quotaBytes = FLINT_PLUGIN_STORAGE_QUOTA,
  ) {
    if (!isFlintModuleId(pluginId)) throw new FlintPluginStorageError('invalid');
    this.#namespace = `${storagePrefix}${pluginId}`;
  }

  #read() {
    const raw = this.#access(backend => backend.getItem(this.#namespace));
    const data = Object.create(null) as Record<string, FlintPluginJson>;
    if (raw === null) return { data, usedBytes: 0 };
    try {
      Object.assign(data, jsonValues.parse(JSON.parse(raw)));
      return { data, usedBytes: bytes(raw) };
    } catch (cause) { throw new FlintPluginStorageError('invalid', cause); }
  }
  #access<T>(operation: (backend: StorageBackend) => T): T {
    if (!this.backend) throw new FlintPluginStorageError('unavailable');
    try { return operation(this.backend); }
    catch (cause) { throw new FlintPluginStorageError('unavailable', cause); }
  }

  get(key: string): FlintPluginJson | undefined {
    return this.#read().data[key];
  }

  set(key: string, value: FlintPluginJson): void {
    const { data } = this.#read();
    let raw: string;
    try {
      data[key] = json.parse(value);
      raw = JSON.stringify(data);
    } catch (cause) { throw new FlintPluginStorageError('invalid', cause); }
    if (bytes(raw) > this.quotaBytes) throw new FlintPluginStorageError('quota');
    this.#access(backend => backend.setItem(this.#namespace, raw));
  }

  inspect() {
    const { data, usedBytes } = this.#read();
    return { data, usedBytes, quotaBytes: this.quotaBytes };
  }

  export(): string {
    return JSON.stringify(this.inspect().data, null, 2);
  }

  clear(): void {
    this.#access(backend => backend.removeItem(this.#namespace));
  }
}
