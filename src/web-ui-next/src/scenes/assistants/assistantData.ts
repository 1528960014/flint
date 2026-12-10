import { daemonSdk } from '@/daemon-sdk';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import type { AssistantWorkspace } from '@/domains/assistantSummary';
export { assistantName, canonicalAssistantId, summarizeAssistant, usableWorkspace, type AssistantWorkspace, type AssistantSummary } from '@/domains/assistantSummary';

export type WorkspaceScope = Pick<AssistantWorkspace, 'id' | 'rootPath'>;
export type WorkspacePatch = Partial<Pick<AssistantWorkspace,
  'name' | 'description' | 'harnessType' | 'harnessModelId'>>;

export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function rememberWorkspace(ws: AssistantWorkspace, expectedId?: string): AssistantWorkspace {
  if (!ws.id || !ws.rootPath || (ws.kind && ws.kind !== 'assistant') ||
    (ws.workspaceKind && ws.workspaceKind !== 'assistant') || (expectedId && ws.id !== expectedId)) {
    throw new Error('服务返回的助理工作区与请求不符，请刷新列表。');
  }
  const assistant = { ...ws, kind: 'assistant' as const };
  useWorkspaceStore.getState().upsertWorkspaceLocal(assistant);
  return assistant;
}

export async function createAssistant(name: string, description: string, systemPrompt: string) {
  const ws = await daemonSdk.workspace.createAssistant(name.trim(), {
    description: description.trim() || undefined,
    systemPrompt: systemPrompt.trim() || undefined,
  });
  // Creating a directory does not unconditionally activate it on the daemon.
  return rememberWorkspace(ws);
}

export async function configureAssistant(id: string, patch: WorkspacePatch) {
  return rememberWorkspace(await daemonSdk.workspace.updateInfo(id, patch), id);
}

