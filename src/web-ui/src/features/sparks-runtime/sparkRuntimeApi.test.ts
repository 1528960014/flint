import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import {
  SPARK_RUNTIME_COMMANDS,
  buildSparkBundleExportRequest,
  sparkRuntimeApi,
} from './sparkRuntimeApi';

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke },
}));

function makeApp(overrides: Partial<MiniAppMeta> = {}): MiniAppMeta {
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
        command: 'spark_db_execute',
        request: { sparkId: 'app', sql: 'insert into t values (?)', params: [{ type: 'integer', value: 1 }] },
      },
      {
        run: () => sparkRuntimeApi.query('app', 'select 1'),
        command: 'spark_db_query',
        request: { sparkId: 'app', sql: 'select 1', params: [] },
      },
      {
        run: () => sparkRuntimeApi.listSnapshots('app'),
        command: 'spark_snapshot_list',
        request: { sparkId: 'app' },
      },
      {
        run: () => sparkRuntimeApi.captureSnapshot('app', 'manual'),
        command: 'spark_snapshot_capture',
        request: { sparkId: 'app', reason: 'manual' },
      },
      {
        run: () => sparkRuntimeApi.rollbackSnapshot('app', 'v1'),
        command: 'spark_snapshot_rollback',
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
        command: 'spark_bundle_export',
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
        command: 'spark_bundle_inspect',
        request: { archivePath: 'C:/tmp/app.spark' },
      },
      {
        run: () => sparkRuntimeApi.importBundle('review-1', ['fs', 'net']),
        command: 'spark_bundle_import',
        request: { reviewId: 'review-1', approved: ['fs', 'net'] },
      },
      {
        run: () => sparkRuntimeApi.authorizeFlintBus('app', 'items.read'),
        command: 'spark_flint_bus_authorize',
        request: { sparkId: 'app', capability: 'items.read' },
      },
    ];

    for (const call of calls) {
      await call.run();
      expect(invoke).toHaveBeenLastCalledWith(call.command, { request: call.request });
    }
    expect(Object.values(SPARK_RUNTIME_COMMANDS).sort()).toEqual([
      'spark_bundle_export',
      'spark_bundle_import',
      'spark_bundle_inspect',
      'spark_db_execute',
      'spark_db_query',
      'spark_flint_bus_authorize',
      'spark_snapshot_capture',
      'spark_snapshot_list',
      'spark_snapshot_rollback',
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
