import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type { HostWindowCorner } from '../types/common';
import type { SparkRecord, SparkSummary } from '../types/spark';

function metadata(raw: unknown): SparkSummary {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid Spark metadata');
  const r = raw as Record<string, unknown>;
  const id = r.id ?? r.sparkId;
  if (typeof id !== 'string' || !id.trim()) throw new Error('Missing Spark metadata id');
  return {
    id, sparkId: id, icon: typeof r.icon === 'string' ? r.icon : undefined,
    name: typeof r.display_name === 'string' && r.display_name ? r.display_name
      : typeof r.name === 'string' ? r.name : id,
    description: typeof r.description === 'string' ? r.description : undefined,
    version: typeof r.version === 'number' || typeof r.version === 'string' ? String(r.version) : undefined,
    updatedAt: typeof r.updated_at === 'number' ? r.updated_at
      : typeof r.updatedAt === 'number' ? r.updatedAt : undefined,
    origin: typeof r.origin === 'string' ? r.origin : undefined,
    pinned: r.pinned === true,
    runtimeProfile: typeof r.runtime_profile === 'string' ? r.runtime_profile : undefined,
  };
}

export function createSparksDomain(rpc: DaemonRpcClient = daemonRpc) {
  const worker = <T>(request: Record<string, unknown>, read: boolean, signal?: AbortSignal) =>
    rpc.invoke<T>('flint_spark_worker', { request }, {
      timeoutTier: read ? 'fast' : 'heavy', idempotent: read, signal,
    });
  return {
    async list(signal?: AbortSignal): Promise<SparkSummary[]> {
      const rows = await rpc.invoke<unknown>('flint_spark_list', undefined, {
        timeoutTier: 'fast', idempotent: true, signal,
      });
      if (!Array.isArray(rows)) throw new Error('Invalid Spark catalog: expected an array');
      return rows.map(metadata);
    },
    async get(input: { appId: string } | string, signal?: AbortSignal): Promise<SparkRecord> {
      const appId = typeof input === 'string' ? input : input.appId;
      const record = await rpc.invoke<Record<string, unknown>>('flint_spark_get', { appId }, {
        timeoutTier: 'standard', idempotent: true, signal,
      });
      const summary = metadata(record);
      if (summary.sparkId !== appId) throw new Error('Unexpected Spark record id');
      const html = record.compiled_html ?? record.compiledHtml;
      return { ...record, ...summary, compiledHtml: typeof html === 'string' ? html : undefined };
    },
    async listRunning(signal?: AbortSignal): Promise<string[]> {
      const ids = await worker<unknown>({ op: 'listRunning' }, true, signal);
      if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
        throw new Error('Invalid Spark worker list');
      }
      return ids;
    },
    restartWorker(sparkId: string, workspacePath?: string): Promise<unknown> {
      return worker({ op: 'restart', sparkId, ...(workspacePath ? { workspacePath } : {}) }, false);
    },
    stopWorker(sparkId: string): Promise<null> {
      return worker({ op: 'stop', sparkId }, false);
    },
    openPip(appId: string, options?: { width?: number; height?: number }): Promise<void> {
      // Electron opens and loads the real spark:// window. The daemon homonym only stores state.
      return rpc.invoke<void>('flint_spark_pip_open', { ...options, appId }, {
        hostLocal: true, timeoutTier: 'standard', idempotent: false,
      });
    },
    snapPip(corner: HostWindowCorner): Promise<void> {
      return rpc.invoke<void>('flint_spark_pip_snap', { corner }, {
        hostLocal: true, timeoutTier: 'fast', idempotent: false,
      });
    },
    closePip(): Promise<void> {
      return rpc.invoke<void>('flint_spark_pip_close', undefined, {
        hostLocal: true, timeoutTier: 'fast', idempotent: false,
      });
    },
  };
}

export const sparksDomain = createSparksDomain();
