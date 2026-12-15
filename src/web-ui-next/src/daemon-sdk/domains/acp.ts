import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  AcpAccountList,
  AcpAccountUsageRequest,
  AcpAccountUsageSnapshot,
  AcpAuthSnapshot,
  AcpAuthStatus,
  AcpClientModelInfo,
  AcpClientSummary,
  AcpClientModelsRequest,
  AcpClientTarget,
  AcpPermissionResponse,
  AcpPermissionResponseRequest,
  AcpSessionOptions,
  AcpSessionOptionsRequest,
  AcpSetSessionModelRequest,
} from '../types/acp';

function requiredId(value: string | undefined, field: string): string {
  if (!value?.trim()) throw new Error(`Missing ACP ${field}`);
  return value;
}

// Only engine references have the "acp:" prefix. Never infer the client from a
// session id (which may be an unrelated UUID) or substitute a default engine.
function clientRequest<T extends AcpClientTarget>({ clientId, engineId, ...scope }: T) {
  if (engineId !== undefined) {
    const engine = engineId.trim();
    if (/^(flint|builtin)$/i.test(engine)) throw new Error('Built-in engine is not an ACP client');
    clientId = engine.replace(/^acp:/, '').trim();
  }
  return { ...scope, clientId: requiredId(clientId, 'clientId') };
}

export function createAcpDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    async getAuthStatus(signal?: AbortSignal, request: { refresh?: boolean; geminiDir?: string } = {}): Promise<AcpAuthStatus> {
      const snapshot = await rpc.invoke<AcpAuthSnapshot>('flint_agy_auth_status', { request }, {
        timeoutTier: 'standard', idempotent: true, signal,
      });
      return { ...snapshot, authenticated: snapshot.status === 'signed_in' };
    },
    listAccounts(signal?: AbortSignal, request: { refresh?: boolean } = {}): Promise<AcpAccountList> {
      return rpc.invoke('flint_agy_auth_list_accounts', { request }, {
        timeoutTier: 'standard', idempotent: true, signal,
      });
    },
    async switchAccount(accountId: string): Promise<AcpAccountList> {
      return rpc.invoke('flint_agy_auth_switch_account', { request: { accountId: requiredId(accountId, 'accountId') } }, {
        timeoutTier: 'heavy', idempotent: false,
      });
    },
    async removeAccount(accountId: string): Promise<AcpAccountList> {
      return rpc.invoke('flint_agy_auth_remove_account', { request: { accountId: requiredId(accountId, 'accountId') } }, {
        timeoutTier: 'heavy', idempotent: false,
      });
    },
    getAccountUsage(request: AcpAccountUsageRequest = {}, signal?: AbortSignal): Promise<AcpAccountUsageSnapshot> {
      return rpc.invoke('flint_agy_auth_usage', { request }, {
        timeoutTier: 'heavy', idempotent: true, signal,
      });
    },
    async listClients(signal?: AbortSignal): Promise<AcpClientSummary[]> {
      const rows = await rpc.invoke<AcpClientSummary[]>('get_acp_clients', undefined, {
        timeoutTier: 'heavy', idempotent: true, signal,
      });
      if (!Array.isArray(rows) || !rows.every(row => typeof row?.id === 'string')) throw new Error('Invalid ACP client list');
      return rows;
    },
    probeClientRequirements(signal?: AbortSignal): Promise<{ id: string; runnable: boolean }[]> {
      return rpc.invoke('probe_acp_client_requirements', { request: {} }, { timeoutTier: 'heavy', idempotent: true, signal });
    },
    initializeClients(): Promise<null> {
      return rpc.invoke('initialize_acp_clients', undefined, { timeoutTier: 'heavy', idempotent: false });
    },
    async getClientModels(target: string | AcpClientModelsRequest, signal?: AbortSignal): Promise<AcpClientModelInfo[]> {
      const request = clientRequest(typeof target === 'string' ? { clientId: target } : target);
      return rpc.invoke('get_acp_client_models', { request }, { timeoutTier: 'standard', idempotent: true, signal });
    },
    async getSessionOptions(target: AcpSessionOptionsRequest, signal?: AbortSignal): Promise<AcpSessionOptions> {
      const request = clientRequest(target);
      requiredId(request.sessionId, 'sessionId');
      // Only the passive branch can be queued as a read. The other branch
      // can start a client and replay history; the host owns its inactivity timeout.
      const passive = request.observeOnly === true;
      return rpc.invoke('get_acp_session_options', { request }, {
        timeoutTier: 'standard', timeoutMs: passive ? undefined : 0, idempotent: passive, signal,
      });
    },
    async setSessionModel(target: AcpSetSessionModelRequest): Promise<AcpSessionOptions> {
      const request = clientRequest(target);
      requiredId(request.sessionId, 'sessionId');
      requiredId(request.modelId, 'modelId');
      return rpc.invoke('set_acp_session_model', { request }, { timeoutTier: 'long', idempotent: false });
    },
    async submitPermissionResponse({ permissionId, approve, optionId }: AcpPermissionResponseRequest): Promise<AcpPermissionResponse> {
      // The daemon indexes a pending response by permissionId, not sessionId or clientId.
      requiredId(permissionId, 'permissionId');
      return rpc.invoke('submit_acp_permission_response', {
        request: { permissionId, approve, ...(optionId !== undefined ? { optionId: requiredId(optionId, 'optionId') } : {}) },
      }, { timeoutTier: 'standard', idempotent: false });
    },
  };
}

export const acpDomain = createAcpDomain();
