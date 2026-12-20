import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn();
const refreshAfterChannelSync = vi.hoisted(() => vi.fn());
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({
  configManager: { refreshAfterChannelSync },
}));
let tauri = true;
let surfaceId = 'desktop-surface';

vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => tauri,
  isTauriRuntime: () => tauri,
}));

vi.mock('@/infrastructure/peer-device/deviceSurface', () => ({
  getActiveSurfaceId: () => surfaceId,
  getActiveSurfaceScope: () => ({ assertCurrent: vi.fn() }),
}));

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({
  api: { invoke: (...args: unknown[]) => invokeMock(...args) },
}));

import {
  CHANNEL_SYNC_COMMANDS,
  applyChannelSync,
  fetchChannelModels,
  listChannelSyncTargets,
  previewChannelSync,
  testChannelConnection,
} from './channelSyncApi';
import type { ChannelDraft } from './types';

const CHANNEL: ChannelDraft = {
  id: 'acme',
  name: 'Acme',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.acme.test/v1',
  apiKey: 'sk-acme-top-secret',
};

beforeEach(() => {
  invokeMock.mockReset();
  tauri = true;
  surfaceId = `surface-${Math.random().toString(36).slice(2)}`;
});

describe('channel sync IPC wrappers', () => {
  it('tests connectivity with the 2 second budget and redacts the key from messages', async () => {
    invokeMock.mockResolvedValue({
      ok: false,
      latencyMs: 12.4,
      errorCode: 'unauthorized',
      message: 'Key sk-acme-top-secret was rejected',
    });

    const result = await testChannelConnection(CHANNEL, 'acme-chat');

    expect(invokeMock).toHaveBeenCalledWith(
      CHANNEL_SYNC_COMMANDS.testConnection,
      {
        request: {
          protocol: 'openai-compatible',
          baseUrl: 'https://api.acme.test/v1',
          apiKey: 'sk-acme-top-secret',
          modelId: 'acme-chat',
          timeoutMs: 2000,
        },
      },
      { timeout: 4000 },
    );
    expect(result).toMatchObject({
      status: 'ok',
      data: { ok: false, latencyMs: 12, errorCode: 'unauthorized' },
    });
    expect(result.status === 'ok' && result.data.message).not.toContain('sk-acme-top-secret');
  });

  it('maps a timeout failure to a stable connection result', async () => {
    invokeMock.mockRejectedValue(new Error('invoke timed out'));

    const result = await testChannelConnection(CHANNEL);

    expect(result).toMatchObject({
      status: 'ok',
      data: { ok: false, errorCode: 'timeout' },
    });
  });

  it('fetches and normalizes models', async () => {
    invokeMock.mockResolvedValue({
      models: [
        { id: ' acme-chat ', displayName: 'Acme Chat', contextWindow: 64000 },
        { id: '', displayName: 'dropped' },
        { id: 'acme-small', contextWindow: 0 },
      ],
    });

    const result = await fetchChannelModels(CHANNEL);

    expect(result).toEqual({
      status: 'ok',
      data: [
        { id: 'acme-chat', displayName: 'Acme Chat', ownedBy: undefined, contextWindow: 64000 },
        { id: 'acme-small', displayName: undefined, ownedBy: undefined, contextWindow: undefined },
      ],
    });
    expect(invokeMock.mock.calls[0][1]).toMatchObject({
      request: { protocol: 'openai-compatible', timeoutMs: 20000 },
    });
  });

  it('previews selected targets and drops unknown remote targets', async () => {
    invokeMock.mockResolvedValue({
      targets: [
        {
          targetId: 'omp',
          filePath: '~/.omp/agent/models.yml',
          format: 'yaml',
          changed: true,
          redactedBefore: 'providers: {}',
          redactedAfter: 'providers: { acme: {} }',
          warnings: ['protocol_needs_openai_bridge', 'unknown-warning'],
        },
        { targetId: 'not-a-target', changed: true },
      ],
    });

    const result = await previewChannelSync(CHANNEL, ['acme-chat'], ['omp']);

    expect(invokeMock).toHaveBeenCalledWith(
      CHANNEL_SYNC_COMMANDS.preview,
      { request: { channel: CHANNEL, selectedModelIds: ['acme-chat'], targets: ['omp'] } },
      { timeout: 30000 },
    );
    expect(result).toEqual({
      status: 'ok',
      data: [{
        targetId: 'omp',
        filePath: '~/.omp/agent/models.yml',
        format: 'yaml',
        changed: true,
        backupPath: undefined,
        redactedBefore: 'providers: {}',
        redactedAfter: 'providers: { acme: {} }',
        warnings: ['protocol_needs_openai_bridge'],
      }],
    });
  });

  it('refreshes only when flint was actually applied', async () => {
    invokeMock.mockResolvedValueOnce({ applied: [{ targetId: 'omp' }] })
      .mockResolvedValueOnce({ applied: [{ targetId: 'flint' }] });
    await applyChannelSync(CHANNEL, ['a'], ['flint', 'omp']);
    expect(refreshAfterChannelSync).not.toHaveBeenCalled();
    await applyChannelSync(CHANNEL, ['a'], ['flint']);
    expect(refreshAfterChannelSync).toHaveBeenCalledOnce();
  });

  it('applies and redacts partial failure messages', async () => {
    invokeMock.mockResolvedValue({
      applied: [{ targetId: 'omp', filePath: '~/.omp/agent/models.yml', backupPath: 'x.bak' }],
      partialFailures: [{ targetId: 'codex', errorCode: 'write_failed', message: 'key sk-acme-top-secret' }],
    });

    const result = await applyChannelSync(CHANNEL, ['acme-chat'], ['omp', 'codex'], 'hash-1');

    expect(invokeMock.mock.calls[0][1]).toMatchObject({
      request: { targets: ['omp', 'codex'], expectedPreviewHash: 'hash-1' },
    });
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.data.applied).toHaveLength(1);
    expect(result.data.partialFailures[0].message).not.toContain('sk-acme-top-secret');
  });

  it('returns desktop_only outside the Tauri host', async () => {
    tauri = false;
    const result = await listChannelSyncTargets(CHANNEL);
    expect(result.status).toBe('desktop_only');
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('degrades to backend_pending when a host command is missing', async () => {
    invokeMock.mockRejectedValue(new Error('Command flint_channel_sync_list_targets not found'));

    const result = await listChannelSyncTargets(CHANNEL);

    expect(result.status).toBe('backend_pending');
    expect(result).toHaveProperty('fallback');
    expect(result.status === 'backend_pending' && result.fallback).toHaveLength(5);
  });
});
