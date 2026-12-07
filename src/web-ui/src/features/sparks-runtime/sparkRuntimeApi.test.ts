import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import {
  SPARK_RUNTIME_COMMANDS,
  buildSparkBundleExportRequest,
  sparkRuntimeApi,
} from './sparkRuntimeApi';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke },
}));

function makeApp(overrides: Partial<SparkMeta> = {}): SparkMeta {
  return {
    id: 'weather-board',
    name: 'Weather board',
    description: '  Local forecast  ',
    icon: 'cloud',
    category: 'utilities',
    tags: [],
    version: 3,
    created_at: 1,
    updated_at: 2,
    permissions: {},
    runtime: {
      source_revision: 'rev-42',
      content_hash: 'hash',
      deps_revision: 'deps',
      deps_dirty: false,
      worker_restart_required: false,
      ui_recompile_required: false,
    },
    ...overrides,
  };
}

describe('sparkRuntimeApi', () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
  });

  it('sends every command with the exact request envelope', async () => {
    const calls: Array<{ run: () => Promise<unknown>; command: string; request: unknown }> = [
      {
        run: () => sparkRuntimeApi.execute('app', 'insert into t values (?)', [{ type: 'integer', value: 1 }]),
        command: 'flint_spark_db_execute',
        request: { sparkId: 'app', sql: 'insert into t values (?)', params: [{ type: 'integer', value: 1 }] },
      },
      {
        run: () => sparkRuntimeApi.query('app', 'select 1'),
        command: 'flint_spark_db_query',
        request: { sparkId: 'app', sql: 'select 1', params: [] },
      },
      {
        run: () => sparkRuntimeApi.listSnapshots('app'),
        command: 'flint_spark_snapshot_list',
        request: { sparkId: 'app' },
      },
      {
        run: () => sparkRuntimeApi.captureSnapshot('app', 'manual'),
        command: 'flint_spark_snapshot_capture',
        request: { sparkId: 'app', reason: 'manual' },
      },
      {
        run: () => sparkRuntimeApi.rollbackSnapshot('app', 'v1'),
        command: 'flint_spark_snapshot_rollback',
        request: { sparkId: 'app', versionId: 'v1' },
      },
      {
        run: () => sparkRuntimeApi.exportBundle({
          sparkId: 'app',
          archivePath: 'C:/tmp/app.spark',
          name: 'App',
          version: '1.0.0',
          entry: 'source/index.html',
        }),
        command: 'flint_spark_bundle_export',
        request: {
          sparkId: 'app',
          archivePath: 'C:/tmp/app.spark',
          name: 'App',
          version: '1.0.0',
          entry: 'source/index.html',
        },
      },
      {
        run: () => sparkRuntimeApi.inspectBundle('C:/tmp/app.spark'),
        command: 'flint_spark_bundle_inspect',
        request: { archivePath: 'C:/tmp/app.spark' },
      },
      {
        run: () => sparkRuntimeApi.importBundle('review-1', ['fs', 'net']),
        command: 'flint_spark_bundle_import',
        request: { reviewId: 'review-1', approved: ['fs', 'net'] },
      },
      {
        run: () => sparkRuntimeApi.authorizeFlintBus('app', 'items.read'),
        command: 'flint_spark_bus_authorize',
        request: { sparkId: 'app', capability: 'items.read' },
      },
    ];

    for (const call of calls) {
      await call.run();
      expect(invoke).toHaveBeenLastCalledWith(call.command, { request: call.request });
    }
    expect(Object.values(SPARK_RUNTIME_COMMANDS).sort()).toEqual([
      'flint_spark_bundle_export',
      'flint_spark_bundle_import',
      'flint_spark_bundle_inspect',
      'flint_spark_bus_authorize',
      'flint_spark_db_execute',
      'flint_spark_db_query',
      'flint_spark_snapshot_capture',
      'flint_spark_snapshot_list',
      'flint_spark_snapshot_rollback',
    ]);
  });

  it('derives export metadata from representable installed permissions', () => {
    const request = buildSparkBundleExportRequest(makeApp({
      permissions: {
        net: { allow: ['example.com'] },
        fs: { write: ['notes/'] },
        shell: { allow: ['git'] },
        host: { clipboard_write: true },
      },
    }), 'C:/tmp/weather-board.spark');

    expect(request).toEqual({
      sparkId: 'weather-board',
      archivePath: 'C:/tmp/weather-board.spark',
      name: 'Weather board',
      version: '3.0.0',
      description: 'Local forecast',
      entry: 'source/index.html',
      permissions: ['fs', 'shell', 'net'],
      sourceRevision: 'rev-42',
    });
  });

  it('uses the root entry for built-in Sparks and omits blank optional fields', () => {
    const request = buildSparkBundleExportRequest(makeApp({
      id: 'builtin-focus',
      description: '   ',
      runtime: undefined,
    }), 'C:/tmp/focus.spark');

    expect(request.entry).toBe('index.html');
    expect(request.description).toBeUndefined();
    expect(request.sourceRevision).toBeUndefined();
    expect(request.permissions).toEqual([]);
  });
});
