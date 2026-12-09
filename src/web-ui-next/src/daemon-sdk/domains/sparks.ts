import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type { HostWindowCorner } from '../types/common';
import type { SparkRecord, SparkSummary } from '../types/spark';

export function createSparksDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    list(signal?: AbortSignal): Promise<SparkSummary[]> {
      return rpc.invoke<SparkSummary[]>('flint_spark_list', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    get(sparkId: string, signal?: AbortSignal): Promise<SparkRecord> {
      return rpc.invoke<SparkRecord>(
        'flint_spark_get',
        { request: { sparkId } },
        { timeoutTier: 'standard', idempotent: true, signal },
      );
    },
    openPip(sparkId: string, options?: { width?: number; height?: number }): Promise<void> {
      return rpc.invoke<void>(
        'flint_spark_pip_open',
        { sparkId, ...options },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    snapPip(corner: HostWindowCorner): Promise<void> {
      return rpc.invoke<void>(
        'flint_spark_pip_snap',
        { corner },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    closePip(): Promise<void> {
      return rpc.invoke<void>('flint_spark_pip_close', undefined, {
        timeoutTier: 'fast',
        idempotent: false,
      });
    },
  };
}

export const sparksDomain = createSparksDomain();
