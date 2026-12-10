import type { SessionComposerDraft } from '../contracts/chat';
import { useChatInteractionStore } from '../stores/chatInteractionStore';

export type ServiceTier = 'default' | 'priority' | 'flex';
export type CapturedAttachment = Readonly<{ id: string; name: string; size: number } & (
  { kind: 'image'; dataUrl: string } | { kind: 'file'; text: string } | { kind: 'asset'; base64: string }
)>;

// Extend the existing session-owned draft. Its lifetime, version identity and
// model overrides stay with the interaction store (no second draft registry).
export interface ComposerDraft extends SessionComposerDraft {
  snapshots?: readonly CapturedAttachment[];
  captureToken?: string;
  restoredMode?: string;
  restoredModelId?: string;
  serviceTier?: ServiceTier;
  lastSubmission?: PromptContent & { turnId: string };
}
export const emptyDraft: ComposerDraft = { text: '', attachmentPaths: [], updatedAt: 0 };
export const attachmentLimits = { count: 12, totalBytes: 8 * 1024 * 1024, fileBytes: 4 * 1024 * 1024, textBytes: 256 * 1024 } as const;

export function updateComposer(sessionId: string, update: (draft: ComposerDraft) => Partial<ComposerDraft>) {
  useChatInteractionStore.setState(state => {
    const current: ComposerDraft = state.draftsBySession[sessionId] ?? emptyDraft;
    return { draftsBySession: { ...state.draftsBySession, [sessionId]: { ...current, ...update(current), updatedAt: Date.now() } } };
  });
}

export function appendSnapshots(sessionId: string, additions: readonly CapturedAttachment[]) {
  updateComposer(sessionId, draft => {
    const snapshots = [...draft.snapshots ?? [], ...additions];
    if (snapshots.length + draft.attachmentPaths.length > attachmentLimits.count ||
        snapshots.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.totalBytes) {
      throw new Error('每条消息最多 12 个附件，快照合计不能超过 8 MiB。');
    }
    return { snapshots };
  });
}

export function clearComposerContent(sessionId: string) {
  updateComposer(sessionId, () => ({ text: '', attachmentPaths: [], snapshots: undefined, captureToken: undefined }));
}

export function clearAfterAdmission(sessionId: string, submitted?: SessionComposerDraft) {
  if (submitted && useChatInteractionStore.getState().draftsBySession[sessionId] === submitted) {
    clearComposerContent(sessionId);
  }
}

const IMAGE_ATTACHMENT_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
export function partitionChatAttachments(paths: readonly string[]) {
  const imageContexts: { imagePath?: string; dataUrl?: string }[] = [];
  const filePaths: string[] = [];
  for (const raw of paths) {
    const entry = raw.trim();
    if (!entry) continue;
    if (/^data:image\//i.test(entry)) imageContexts.push({ dataUrl: entry });
    else if (IMAGE_ATTACHMENT_EXT_RE.test(entry)) imageContexts.push({ imagePath: entry });
    else filePaths.push(entry);
  }
  return { imageContexts, filePaths };
}

export interface PromptContent {
  content: string;
  attachmentPaths?: readonly string[];
  snapshots?: readonly CapturedAttachment[];
}

export function buildPrompt({ content, attachmentPaths = [], snapshots = [] }: PromptContent, published: ReadonlyMap<string, string> = new Map()) {
  const { imageContexts, filePaths } = partitionChatAttachments(attachmentPaths);
  const names = [...filePaths, ...snapshots.map(f => f.name)];
  const files: { name: string; text: string }[] = [];
  for (const file of snapshots) {
    if (file.kind === 'image') imageContexts.push({ dataUrl: file.dataUrl });
    else if (file.kind === 'file') files.push({ name: file.name, text: file.text });
    else {
      const path = published.get(file.id);
      if (!path) throw new Error('附件副本尚未就绪：' + file.name);
      filePaths.push(path);
    }
  }
  if (!content.trim() && !imageContexts.length && !filePaths.length && !files.length) return null;
  const displayContent = content || names.map(p => '@' + p).join(' ') || '[图片]';
  // Text and image bytes travel to the executor. A controller's File.name
  // alone is never presented as a daemon-readable path.
  const parts = [content, filePaths.length ? '<attached_files>\n' + filePaths.map(p => '- ' + p).join('\n') + '\n</attached_files>' : '',
    files.length ? '<file_snapshots>\n' + JSON.stringify(files) + '\n</file_snapshots>' : ''];
  return { userInput: parts.filter(Boolean).join('\n\n') || displayContent, displayContent, imageContexts, copiedPaths: Array.from(published.values()) };
}

export function acpImages(images: NonNullable<ReturnType<typeof buildPrompt>>['imageContexts']) {
  return images.map(({ dataUrl, imagePath }) => ({
    id: crypto.randomUUID(), data_url: dataUrl, image_path: imagePath,
    mime_type: dataUrl?.slice(5, dataUrl.indexOf(';')) ?? '',
  }));
}
