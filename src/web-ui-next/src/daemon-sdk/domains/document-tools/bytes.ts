export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
export function fromBase64(value: unknown): Uint8Array {
  if (typeof value !== 'string') throw new Error('Missing binary file content');
  const binary = atob(value);
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

type Call = (request: Record<string, unknown>) => Promise<unknown>;
interface Stage {
  id: string; digest: string; expectedHash: string;
  /** The only possible cursors after an ambiguous append. No retained file bytes. */
  from: number; to: number;
}
class InvalidCursor extends Error {}
const disconnected = (e: unknown) => {
  const kind = (e as {kind?: string} | null)?.kind;
  return kind === 'DISCONNECTED' || kind === 'TIMEOUT' || /disconnect|offline|timed? out|connection lost/i.test(String(e));
};

/** One publisher per pinned host. Retain only ambiguous transfers, never bytes or
 * controller paths. A later explicit retry cannot append until status resolves. */
export function createWorkspacePublisher(call: Call) {
  const stages = new Map<string, Stage>();
  const active = new Set<string>();
  async function send(path: string, bytes: Uint8Array, expectedHash: string) {
    if (expectedHash !== '' && !/^[0-9a-f]{64}$/.test(expectedHash)) throw new Error('Invalid expected hash');
    const totalBytes = bytes.length, digest = await sha256(bytes);
    let previous = stages.get(path);
    if (previous && (previous.digest !== digest || previous.expectedHash !== expectedHash)) {
      // Changed draft/consent needs another transfer. Do not resume the old payload.
      await call({ action:'cancel', path, transferId:previous.id }).catch(() => {});
      stages.delete(path); previous = undefined;
    }
    const stage: Stage = previous ?? {
      id: Array.from(crypto.getRandomValues(new Uint8Array(32)), x => x.toString(16).padStart(2, '0')).join(''),
      digest, expectedHash, from:0, to:0,
    };
    const invoke = async (action: string, fields = {}) => {
      const raw = await call({transferId:stage.id, path, action, ...fields});
      const status = raw as { transferId?: string; nextOffset: number; totalBytes?: number; completed?: boolean } | null;
      if (!status || status.transferId !== stage.id || status.totalBytes !== totalBytes ||
        typeof status.completed !== 'boolean' || !Number.isSafeInteger(status.nextOffset) ||
        status.nextOffset < 0 || status.nextOffset > totalBytes || (status.completed && status.nextOffset !== totalBytes)) {
        throw new InvalidCursor('Invalid host upload cursor');
      }
      return status;
    };
    try {
      const cursor = previous ? await invoke('status') : await invoke('begin', {sha256:digest, totalBytes, expectedHash});
      if ((!previous && cursor.completed) || (cursor.nextOffset !== stage.from && cursor.nextOffset !== stage.to)) {
        throw new InvalidCursor('Unexpected resume cursor');
      }
      if (!cursor.completed) {
        for (let offset = cursor.nextOffset; offset < totalBytes;) {
          const end = Math.min(offset + 192 * 1024, totalBytes);
          stage.from = offset; stage.to = end;
          const fields = {offset, contentBase64:toBase64(bytes.subarray(offset,end))};
          let next;
          try { next = await invoke('append', fields); }
          catch (e) {
            if (e instanceof InvalidCursor) throw e;
            next = await invoke('status');
            if (next.nextOffset === offset && !next.completed) next = await invoke('append', fields);
          }
          if (next.completed || next.nextOffset !== end) throw new InvalidCursor('Unexpected append offset');
          offset = end;
        }
        stage.from = stage.to = totalBytes;
        if (!(await invoke('finish')).completed) throw new InvalidCursor('Host did not publish the file');
      }
      stages.delete(path);
    } catch (error) {
      if (disconnected(error)) stages.set(path,stage);
      else {
        stages.delete(path);
        await call({action:'cancel',path,transferId:stage.id}).catch(() => {});
      }
      throw error;
    }
  }
  return async (path: string, bytes: Uint8Array, expectedHash: string) => {
    if (active.has(path)) throw new Error('Another upload is in progress for this document');
    active.add(path);
    try { await send(path,bytes,expectedHash); } finally { active.delete(path); }
  };
}
