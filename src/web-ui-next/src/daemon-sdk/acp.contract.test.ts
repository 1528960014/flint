import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpDomain } from './domains/acp';
import { daemonRpc } from './rpcClient';
import type { AcpAccountList, AcpAuthSnapshot, AcpSessionOptions } from './types/acp';

const acp = createAcpDomain(daemonRpc);
const signal = new AbortController().signal;
const account = {
  id: 'account-uid', displayName: 'Profile', email: null, active: true, authKind: 'api_key',
  geminiDir: null, lastVerifiedAt: null,
} as const;
const list: AcpAccountList = {
  status: 'signed_in', activeAccountId: account.id, accounts: [account], authKind: 'api_key',
  adcAvailable: false, cachedGoogleEmails: [], checkedAt: '2026-06-01T00:00:00Z', backendAvailable: true,
};
const snapshot: AcpAuthSnapshot = { ...list, flow: null, agyPath: '/bin/agy' };
const model = { id: 'vendor/model', name: 'Model', providerName: 'vendor', description: null,
  supportedReasoningEfforts: ['medium'], contextWindow: 65536 };
const options: AcpSessionOptions = {
  currentModelId: model.id, availableModels: [model], modelConfigId: 'selector',
  configOptions: [
    { id: 'mode', name: 'Mode', description: null, type: 'select', currentValue: 'plan',
      options: [{ value: 'plan', name: 'Plan', description: null }] },
    { id: 'fast', name: 'Fast', description: null, type: 'boolean', currentValue: false },
  ], contextUsage: null, availableCommands: [], agentDisconnected: true,
};
const scope = { sessionId: 'session-uuid', workspaceId: 'ws', workspacePath: '/repo',
  remoteConnectionId: 'ssh-key', remoteSshHost: 'server' };
afterEach(() => vi.restoreAllMocks());

describe('acp_bridge RPC contracts', () => {
  it.each(['signed_in', 'signed_out', 'checking', 'cli_missing'] as const)(
    'uses AGY status %s, independently of the selected account', async status => {
      const data = { ...snapshot, status, activeAccountId: status === 'signed_in' ? null : account.id };
      const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(data);
      const request = { geminiDir: '/profile', refresh: true };
      expect(await acp.getAuthStatus(signal, request)).toEqual({ ...data, authenticated: status === 'signed_in' });
      expect(invoke).toHaveBeenCalledWith('flint_agy_auth_status', { request }, expect.objectContaining({ signal, idempotent: true }));
    });

  it('lists, switches and removes by the returned account id, retaining the whole updated list', async () => {
    const removed = { ...list, status: 'signed_out', activeAccountId: null, accounts: [] };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce(list).mockResolvedValueOnce(list).mockResolvedValueOnce(removed);
    const accounts = await acp.listAccounts(signal);
    expect(accounts).toEqual(list);
    const accountId = accounts.accounts[0]!.id;
    expect(await acp.switchAccount(accountId)).toEqual(list);
    expect(await acp.removeAccount(accountId)).toEqual(removed);
    expect(invoke.mock.calls).toEqual([
      ['flint_agy_auth_list_accounts', { request: {} }, expect.objectContaining({ signal, idempotent: true })],
      ['flint_agy_auth_switch_account', { request: { accountId } }, expect.objectContaining({ idempotent: false })],
      ['flint_agy_auth_remove_account', { request: { accountId } }, expect.objectContaining({ idempotent: false })],
    ]);
  });

  it('initializes explicitly and reads a catalog for the selected engine, without inventing per-model client ids', async () => {
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce(null).mockResolvedValueOnce([model]);
    expect(await acp.initializeClients()).toBeNull();
    expect(await acp.getClientModels({ engineId: 'acp:omp' }, signal)).toEqual([model]);
    expect(invoke.mock.calls).toEqual([
      ['initialize_acp_clients', undefined, expect.objectContaining({ idempotent: false })],
      ['get_acp_client_models', { request: { clientId: 'omp' } }, expect.objectContaining({ idempotent: true, signal })],
    ]);
  });

  it('does not silently discover local models for SSH workspaces', async () => {
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockRejectedValue(new Error('ACP model discovery is not available for SSH workspaces'));
    await expect(acp.getClientModels({ clientId: 'omp', remoteConnectionId: 'ssh-key' })).rejects.toThrow('SSH');
    expect(invoke).toHaveBeenCalledWith('get_acp_client_models', { request: { clientId: 'omp', remoteConnectionId: 'ssh-key' } }, expect.any(Object));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('observes remote session options and accepts the daemon-confirmed options after a selection', async () => {
    const updated = { ...options, currentModelId: 'confirmed', agentDisconnected: false };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValueOnce(options).mockResolvedValueOnce(updated);
    const target = { ...scope, engineId: 'acp:codex' };
    expect(await acp.getSessionOptions({ ...target, observeOnly: true }, signal)).toEqual(options);
    expect(await acp.setSessionModel({ ...target, modelId: model.id })).toEqual(updated);
    expect(invoke.mock.calls).toEqual([
      ['get_acp_session_options', { request: { ...scope, clientId: 'codex', observeOnly: true } }, expect.objectContaining({ signal, idempotent: true })],
      ['set_acp_session_model', { request: { ...scope, clientId: 'codex', modelId: model.id } }, expect.objectContaining({ idempotent: false })],
    ]);
  });

  it('keeps a connecting options request distinct from an observation', async () => {
    const request = { clientId: 'codex', sessionId: 's', observeOnly: false };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(options);
    expect(await acp.getSessionOptions(request)).toEqual(options);
    expect(invoke).toHaveBeenCalledWith('get_acp_session_options', { request }, expect.objectContaining({ idempotent: false }));
  });

  it('sends the permission id, decision and actual option id; leaves fallback choice to daemon when absent', async () => {
    const permissionId = 'acp_permission_uuid';
    const reply = { permissionId, resolved: true };
    const invoke = vi.spyOn(daemonRpc, 'invoke').mockResolvedValue(reply);
    for (const request of [{ permissionId, approve: false, optionId: 'deny-this-operation' }, { permissionId, approve: true }]) {
      expect(await acp.submitPermissionResponse(request)).toEqual(reply);
      expect(invoke).toHaveBeenLastCalledWith('submit_acp_permission_response', { request }, expect.objectContaining({ idempotent: false }));
    }
  });

  it('does not dispatch with missing identity or a built-in engine', async () => {
    const invoke = vi.spyOn(daemonRpc, 'invoke');
    await expect(acp.getClientModels('')).rejects.toThrow('clientId');
    await expect(acp.getSessionOptions({ engineId: 'builtin', sessionId: 's' })).rejects.toThrow('ACP client');
    await expect(acp.setSessionModel({ engineId: 'acp:', sessionId: 's', modelId: 'm' })).rejects.toThrow('clientId');
    await expect(acp.removeAccount(' ')).rejects.toThrow('accountId');
    expect(invoke).not.toHaveBeenCalled();
  });
});
