import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { appendSnapshots, attachmentLimits, updateComposer, type ComposerDraft, type CapturedAttachment } from '@/domains/chat-engine/composerDraft';

const imageMimes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  bmp: 'image/bmp', avif: 'image/avif',
};

// DataTransfer.files/items become inaccessible as soon as the event returns.
export function transferredFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []);
  return files.length ? files : Array.from(data.items ?? []).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

function read(file: Blob, asUrl: boolean): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => reader.result !== null ? resolve(reader.result) : reject(new Error('附件内容为空'));
    reader.onerror = () => reject(reader.error ?? new Error('无法读取附件'));
    if (asUrl) reader.readAsDataURL(file);
    else reader.readAsArrayBuffer(file);
  });
}

export async function captureAttachment(file: File): Promise<CapturedAttachment> {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const mime = Object.values(imageMimes).includes(file.type) ? file.type : Object.hasOwn(imageMimes, ext) ? imageMimes[ext] : undefined;
  if (file.size > attachmentLimits.fileBytes) throw new Error('单个附件不能超过 4 MiB；大文件请用工作区路径引用');
  const base = { id: crypto.randomUUID(), name: file.name || '剪贴板附件', size: file.size };
  if (mime) {
    const dataUrl = String(await read(file.slice(0, file.size, mime), true));
    return Object.freeze({ ...base, kind: 'image', dataUrl });
  }
  const bytes = await read(file, false) as ArrayBuffer;
  if (file.size <= attachmentLimits.textBytes && !/^(?:audio\/|video\/|application\/(?:pdf|zip|gzip))/.test(file.type) &&
      !new Uint8Array(bytes).some(b => b < 9 || (b > 13 && b < 32))) {
    try {
      return Object.freeze({ ...base, kind: 'file', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) });
    } catch {
      // Keep non-UTF8 bytes intact.
    }
  }
  const encoded = String(await read(new Blob([bytes]), true));
  return Object.freeze({ ...base, kind: 'asset', base64: encoded.slice(encoded.indexOf(',') + 1) });
}

// Track an in-flight drop in its draft rather than the mounted textarea.
// Navigation keeps the snapshot; clearing/deleting the draft invalidates it.
export async function captureToDraft(sessionId: string, files: File[]) {
  if (!files.length) return;
  const token = crypto.randomUUID();
  updateComposer(sessionId, d => {
    if (d.captureToken) throw new Error('请稍候，上一批附件仍在读取');
    if (files.length + (d.snapshots?.length ?? 0) + d.attachmentPaths.length > attachmentLimits.count ||
        files.reduce((n, f) => n + f.size, 0) + (d.snapshots ?? []).reduce((n, f) => n + f.size, 0) > attachmentLimits.totalBytes) {
      throw new Error('每条消息最多 12 个附件，快照合计不能超过 8 MiB。');
    }
    return { captureToken: token };
  });
  const current = () => (useChatInteractionStore.getState().draftsBySession[sessionId] as ComposerDraft | undefined)?.captureToken === token;
  try {
    const captured = await Promise.all(files.map(file => captureAttachment(file)
      .catch(error => { throw new Error(file.name + '：' + String(error)); })));
    if (current()) appendSnapshots(sessionId, captured);
  } finally {
    if (current()) updateComposer(sessionId, () => ({ captureToken: undefined }));
  }
}
