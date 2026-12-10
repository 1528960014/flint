import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk, type AcpSessionOptions } from '@/daemon-sdk';
import { readAcpModelSettings } from './acpModelSettings';

afterEach(() => vi.restoreAllMocks());

it('inspects the chosen engine catalog without a session or a fabricated default model', async () => {
  const catalog = vi.spyOn(daemonSdk.acp, 'getClientModels').mockResolvedValue([]);
  const options = vi.spyOn(daemonSdk.acp, 'getSessionOptions');
  const signal = new AbortController().signal;
  expect(await readAcpModelSettings({ engineId: 'acp:omp' }, signal)).toEqual({ models: [], options: null });
  expect(catalog).toHaveBeenCalledWith({ engineId: 'acp:omp' }, signal);
  await expect(readAcpModelSettings({ engineId: 'acp:omp', remoteSshHost: 'server' })).rejects.toThrow('SSH');
  expect(catalog).toHaveBeenCalledTimes(1);
  expect(options).not.toHaveBeenCalled();
});

it('uses only the scoped passive snapshot for a selected session, including an empty initial snapshot', async () => {
  const snapshot: AcpSessionOptions = {
    availableModels: [], currentModelId: null, configOptions: [], modelConfigId: null,
    contextUsage: null, needsInitialOptions: true,
  };
  const options = vi.spyOn(daemonSdk.acp, 'getSessionOptions').mockResolvedValue(snapshot);
  const catalog = vi.spyOn(daemonSdk.acp, 'getClientModels');
  const target = { engineId: 'codex', sessionId: 'opaque-session', workspaceId: 'owner',
    workspacePath: '/remote', remoteConnectionId: 'conn', remoteSshHost: 'server' };
  const signal = new AbortController().signal;
  expect(await readAcpModelSettings(target, signal)).toEqual({ models: [], options: snapshot });
  expect(options).toHaveBeenCalledWith({ ...target, observeOnly: true }, signal);
  expect(catalog).not.toHaveBeenCalled();
});
