import { daemonSdk } from '@/daemon-sdk';
import type { AcpClientModelInfo, AcpClientTarget, AcpSessionOptions } from '@/daemon-sdk/types/acp';
import type { SessionScope } from '@/daemon-sdk/types/session';

export type AcpSettingsModelTarget = AcpClientTarget & SessionScope & { sessionId?: string };

/** Inspect the selected engine without starting a session or probing a local catalog for an SSH session. */
export async function readAcpModelSettings(
  target: AcpSettingsModelTarget,
  signal?: AbortSignal,
): Promise<{ models: AcpClientModelInfo[]; options: AcpSessionOptions | null }> {
  if (target.sessionId !== undefined) {
    const options = await daemonSdk.acp.getSessionOptions({ ...target, sessionId: target.sessionId, observeOnly: true }, signal);
    return { models: options.availableModels, options };
  }
  if (target.remoteSshHost && !target.remoteConnectionId) {
    throw new Error('ACP model discovery is not available for SSH workspaces');
  }
  const client: AcpClientTarget = target.clientId !== undefined
    ? { clientId: target.clientId } : { engineId: target.engineId };
  const models = await daemonSdk.acp.getClientModels({ ...client, remoteConnectionId: target.remoteConnectionId }, signal);
  return { models, options: null };
}
