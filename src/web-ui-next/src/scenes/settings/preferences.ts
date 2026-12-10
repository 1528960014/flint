import { daemonSdk } from '@/daemon-sdk';

export interface Preference {
  id: string; label: string; help?: string;
  options?: readonly (readonly [string, string])[];
  read(signal?: AbortSignal): Promise<string>;
  save(value: string): Promise<void>;
  validate?(value: string): void;
}

export const yesNo = [['true', '开启'], ['false', '关闭']] as const;

export async function optionalConfig<T>(path: string, fallback: T, signal?: AbortSignal): Promise<T> {
  try {
    return await daemonSdk.config.get<T>({ path, skipRetryOnNotFound: true }, signal);
  } catch (err) {
    // Only a missing key means "use the product default". Offline is not a value.
    if (err instanceof Error && err.message.includes("Config path not found: '" + path + "'")) return fallback;
    throw err;
  }
}

export function configPreference(path: string, label: string, fallback: string | boolean,
  options?: Preference['options'], help?: string): Preference {
  return {
    id: path, label, options, help,
    read: async signal => {
      const v = await optionalConfig(path, fallback, signal);
      if (typeof v !== typeof fallback) throw new Error('配置格式不匹配：' + path);
      return String(v);
    },
    save: async v => {
      await daemonSdk.config.set({ path, value: typeof fallback === 'boolean' ? v === 'true' : v });
    },
  };
}
