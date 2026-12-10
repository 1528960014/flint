import { isDesktopHostRuntime } from '@/infrastructure/desktop-host/runtime';
import { invokeExternalCatalogCommand, invokeExternalSourceCommand } from './ExternalSourcesAPI';
import type { ExternalSessionEcosystem } from '@/shared/types/external-session';

export type { ExternalSessionEcosystem } from '@/shared/types/external-session';
export interface RemovedExternalSession {
  ecosystemId: ExternalSessionEcosystem;
  sessionId: string;
  sessionName: string;
  workspaceId: string;
  workspaceName: string;
}
// Removed-session recovery was owned by the retired external-source service,
// not the native session store. Negotiate desktop support before either RPC.
function invokeRecovery<T>(command: string, request: Record<string, unknown>): Promise<T> {
  return isDesktopHostRuntime()
    ? invokeExternalCatalogCommand<T>(command, { request })
    : invokeExternalSourceCommand<T>(command, { request });
}

export const externalSessionImportAPI = {
  async listRemoved(ecosystemId: ExternalSessionEcosystem): Promise<RemovedExternalSession[]> {
    const entries = await invokeRecovery<unknown>('list_removed_external_sessions', { ecosystemId });
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object'
      || entry.ecosystemId !== ecosystemId
      || !['sessionId', 'sessionName', 'workspaceId', 'workspaceName'].every(key => typeof entry[key] === 'string')
      || !entry.sessionId || !entry.workspaceId)) {
      throw new Error('Invalid removed source session response');
    }
    return entries as RemovedExternalSession[];
  },

  restoreRemoved(sessionId: string, targetWorkspaceId: string, ecosystemId: ExternalSessionEcosystem): Promise<void> {
    return invokeRecovery('restore_removed_external_session', { sessionId, targetWorkspaceId, ecosystemId });
  },
};
