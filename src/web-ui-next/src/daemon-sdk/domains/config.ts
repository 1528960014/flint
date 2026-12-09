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
    set(request: SetConfigRequest): Promise<void> {
      return rpc.invoke<void>(
        'set_config',
        { request },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    reset(path?: string): Promise<void> {
      return rpc.invoke<void>(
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
    setI18nConfig(language: string): Promise<void> {
      return rpc.invoke<void>(
        'i18n_set_config',
        { request: { currentLanguage: language } },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const configDomain = createConfigDomain();
