import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type { GetConfigRequest, I18nConfigSnapshot, SetConfigRequest } from '../types/config';

export function createConfigDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    get<T = unknown>(request: GetConfigRequest, signal?: AbortSignal): Promise<T> {
      return rpc.invoke<T>(
        'get_config',
        { request },
        { timeoutTier: 'fast', idempotent: true, quiet: request.skipRetryOnNotFound, signal },
      );
    },
    getMany(paths: string[], signal?: AbortSignal): Promise<Record<string, unknown>> {
      return rpc.invoke<Record<string, unknown>>(
        'get_configs',
        { request: { paths } },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
    },
    getAll(signal?: AbortSignal): Promise<Record<string, unknown>> {
      return rpc.invoke<Record<string, unknown>>(
        'get_all_config',
        undefined,
        { timeoutTier: 'standard', idempotent: true, signal },
      );
    },
    async set(request: SetConfigRequest): Promise<void> {
      await rpc.invoke<string>(
        'set_config',
        { request },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    async reset(path?: string): Promise<void> {
      if (path !== undefined && !path.trim()) throw new Error('Empty config reset path');
      await rpc.invoke<string>(
        'reset_config',
        path ? { request: { path } } : undefined,
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    reload(): Promise<void> {
      return rpc.invoke<void>('reload_config', undefined, {
        timeoutTier: 'standard',
        idempotent: false,
      });
    },
    getI18nConfig(signal?: AbortSignal): Promise<I18nConfigSnapshot> {
      return rpc.invoke<I18nConfigSnapshot>('get_i18n_config', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    getCurrentLanguage(signal?: AbortSignal): Promise<string> {
      return rpc.invoke<string>('i18n_get_current_language', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    async setI18nConfig(language: string): Promise<void> {
      await rpc.invoke<string>(
        'i18n_set_config',
        { request: { currentLanguage: language } },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const configDomain = createConfigDomain();
