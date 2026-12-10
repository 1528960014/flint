import { daemonSdk } from '@/daemon-sdk';
import type { WorkspaceScope } from './assistantData';

export const personaFiles = ['IDENTITY.md', 'SOUL.md', 'USER.md'] as const;
export type PersonaFile = typeof personaFiles[number];

function fileRequest({ id, rootPath }: WorkspaceScope, file: PersonaFile) {
  if (!id.trim() || !rootPath.trim() || !personaFiles.includes(file)) {
    throw new Error('无效的助理工作区或人设文件。');
  }
  // The operand belongs to the daemon, not the OS running the renderer.
  const root = rootPath.startsWith('/') ? rootPath : rootPath.replace(/\\/g, '/');
  return { workspaceId: id, workspacePath: rootPath, filePath: `${root.replace(/\/+$/, '')}/${file}` };
}

export async function readPersonaFile(workspace: WorkspaceScope, file: PersonaFile, signal: AbortSignal): Promise<string> {
  const request = fileRequest(workspace, file);
  let content: unknown;
  try {
    content = await daemonSdk.rpc.invoke('read_file_content', { request }, { idempotent: true, signal });
  } catch (error) {
    // Like the old panel, allow creating a missing document. A missing
    // workspace, method, or SSH connection is NOT an empty document.
    const message = error instanceof Error ? error.message : String(error);
    if (!signal.aborted && /^Failed to read file '.+': .*\(os error 2\)$/s.test(message)) return '';
    throw error;
  }
  if (typeof content !== 'string') throw new Error('守护进程未返回完整的文件文本。');
  return content;
}

export async function writePersonaFile(workspace: WorkspaceScope, file: PersonaFile, content: string): Promise<void> {
  // Do not replay mutations on reconnect, or abort waiting for an already
  // dispatched write: neither would cancel the daemon's actual disk write.
  await daemonSdk.rpc.invoke('write_file_content', {
    request: { ...fileRequest(workspace, file), content },
  }, { idempotent: false });
}
