import { daemonSdk } from '@/daemon-sdk';
import { buildPrompt, type PromptContent } from './composerDraft';

export interface WorkspacePrompt extends PromptContent {
  workspacePath?: string | null;
  workspaceId?: string | null;
  allowWorkspaceCopies?: boolean;
}

// Native start_dialog_turn accepts image contexts and text, not arbitrary
// binary blocks. Publish a *copy* only on explicit send/queue consent, never
// on paste, preview or merely opening a draft. The returned path belongs to
// the executor, not the controller. Snapshots never overwrite original files.
export async function prepareWorkspacePrompt(input: WorkspacePrompt, sdk: Pick<typeof daemonSdk, 'rpc'>) {
  const assets = input.snapshots?.filter(s => s.kind === 'asset') ?? [];
  if (!assets.length) return buildPrompt(input);
  if (!input.allowWorkspaceCopies || !input.workspacePath) {
    throw new Error('请先确认将附件副本保存到当前工作区。');
  }
  const published = new Map<string, string>();
  const folder = 'chat-attachments/' + crypto.randomUUID();
  try {
    for (const file of assets) {
      const leaf = (file.name.split(/[\\/]/).at(-1) ?? '').replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(-96).replace(/[. ]+$/, '') || 'file';
      const relativePath = folder + '/' + (published.size + 1) + '-' + leaf;
      const result = await sdk.rpc.invoke<{ status: string; bytesWritten: number; path: string }>('workspace_file_upload', {
        request: { workspacePath: input.workspacePath, workspaceId: input.workspaceId ?? undefined,
          action: 'single', relativePath, contentBase64: file.base64 },
      }, { timeoutTier: 'long', idempotent: false });
      if (result?.status !== 'completed' || result.bytesWritten !== file.size || typeof result.path !== 'string' || !result.path) throw new Error('未收到完整文件回执');
      published.set(file.id, result.path);
    }
    return buildPrompt(input, published);
  } catch (e) {
    throw new Error('文件上传未完成，消息未提交。请检查工作区 ' + folder + '：' + String(e));
  }
}
