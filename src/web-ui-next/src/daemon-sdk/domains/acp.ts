import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  AcpAuthStatus,
  AcpClientModelInfo,
  AcpPermissionResponseRequest,
  AcpSessionOption,
} from '../types/acp';

export function createAcpDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    async getAuthStatus(signal?: AbortSignal): Promise<AcpAuthStatus> {
      const raw = await rpc.invoke<Record<string, unknown>>('flint_agy_auth_status', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      const accounts = Array.isArray(raw?.accounts)
        ? (raw.accounts as AcpAuthStatus['accounts'])
        : [];
      const activeAccountId =
        typeof raw?.activeAccountId === 'string' ? raw.activeAccountId : null;
      const authenticated =
        typeof raw?.authenticated === 'boolean'
          ? raw.authenticated
          : raw?.status === 'authenticated' || Boolean(activeAccountId);
      return {
        authenticated,
        activeAccountId,
        accounts,
      };
    },
    async listAccounts(signal?: AbortSignal): Promise<AcpAuthStatus['accounts']> {
      const raw = await rpc.invoke<unknown>('flint_agy_auth_list_accounts', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
      if (Array.isArray(raw)) return raw as AcpAuthStatus['accounts'];
      if (raw && typeof raw === 'object' && Array.isArray((raw as { accounts?: unknown }).accounts)) {
        return (raw as { accounts: AcpAuthStatus['accounts'] }).accounts;
      }
      return [];
    },
    switchAccount(accountId: string): Promise<void> {
      return rpc.invoke<void>(
        'flint_agy_auth_switch_account',
        { accountId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    removeAccount(accountId: string): Promise<void> {
      return rpc.invoke<void>(
        'flint_agy_auth_remove_account',
        { accountId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    initializeClients(): Promise<void> {
      return rpc.invoke<void>('initialize_acp_clients', undefined, {
        timeoutTier: 'heavy',
        idempotent: false,
      });
    },
    getClientModels(clientId?: string, signal?: AbortSignal): Promise<AcpClientModelInfo[]> {
      return rpc.invoke<AcpClientModelInfo[]>(
        'get_acp_client_models',
        clientId ? { clientId } : undefined,
        { timeoutTier: 'standard', idempotent: true, signal },
      );
    },
    getSessionOptions(sessionId: string, signal?: AbortSignal): Promise<AcpSessionOption[]> {
      return rpc.invoke<AcpSessionOption[]>(
        'get_acp_session_options',
        { sessionId },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
    },
    setSessionModel(sessionId: string, modelId: string): Promise<void> {
      return rpc.invoke<void>(
        'set_acp_session_model',
        { sessionId, modelId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    submitPermissionResponse(request: AcpPermissionResponseRequest): Promise<void> {
      return rpc.invoke<void>(
        'submit_acp_permission_response',
        { request },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
  };
}

export const acpDomain = createAcpDomain();
