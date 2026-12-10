import { daemonRpc } from '../../rpcClient';
import { daemonEventStream } from '../../eventStream';
import type { RpcCallOptions } from '../../types/common';
import { fromBase64, createWorkspacePublisher } from './bytes';
import type { DocumentOrigin, DocumentPort } from './types';
export type * from './types';

export interface BoundTransport {
  invoke(command: string, args: Record<string, unknown>, options?: RpcCallOptions): Promise<unknown>;
  listen(event: string, fn: (value: unknown) => void): () => void;
  /** Optional negotiated log stream on this same execution host. Filter by requestId. */
  watchCompileLog?(requestId: string, append: (line: string) => void): () => void;
}
export interface DocumentBinding {
  origin: DocumentOrigin;
  /** The document/workspace owner checks its generation, route and device, not just the path. */
  assertCurrent(): void;
  /** Required for peer routes; must already be pinned to origin.surfaceId. */
  transport?: BoundTransport;
  /** Opt in only on independently negotiated execution-host guarantees. Daemon v1 has neither. */
  uploadProtocol?: 'cursor-sha256-cas-v1';
  executionHostLatex?: boolean;
  editorAi?: boolean;
}
export function bindDocumentPort(binding: DocumentBinding): DocumentPort {
  const origin = Object.freeze({ ...binding.origin });
  const { assertCurrent, transport, uploadProtocol } = binding;
  if (!origin.workspaceId || !origin.workspacePath || !origin.surfaceId ||
      (origin.kind === 'ssh' && !origin.connectionId) || (origin.kind === 'peer' && !transport)) {
    throw new Error('Unbound document execution target');
  }
  const route: BoundTransport = transport ?? {
    invoke: (cmd, args, options) => daemonRpc.invoke(cmd, args, options),
    listen: (event, fn) => daemonEventStream.listen(event, fn),
  };
  const scope = { workspaceId: origin.workspaceId, workspacePath: origin.workspacePath,
    ...(origin.connectionId ? { connectionId: origin.connectionId } : {}),
    ...(origin.kind === 'ssh' ? { remote: true } : {}) };
  const call = async (command: string, request: Record<string, unknown>, options: RpcCallOptions = {}) => {
    assertCurrent();
    const result = await route.invoke(command, { request: { ...request, ...scope } }, options);
    assertCurrent();
    return result;
  };
  const read = async (filePath: string, signal?: AbortSignal) => {
    const data = await call('read_file_content', { filePath, encoding: 'base64' }, { idempotent: true, signal });
    if (typeof data === 'string') return fromBase64(data);
    const row = data as { content?: unknown; encoding?: string; truncated?: boolean; size?: number } | null;
    if (!row || row.truncated || row.encoding !== 'base64') throw new Error('Expected complete base64 file');
    const bytes = fromBase64(row.content);
    if (row.size !== undefined && bytes.length !== row.size) throw new Error('Incomplete binary file');
    return bytes;
  };
  return {
    origin, assertCurrent, read,
    async readOptional(path, signal) {
      const exists = await call('check_file_exists', { path }, { idempotent: true, signal });
      if (exists === false) return null;
      if (exists !== true) throw new Error('Invalid file existence response');
      return read(path, signal);
    },
    write: transport && uploadProtocol === 'cursor-sha256-cas-v1' ? createWorkspacePublisher(
      req => call('workspace_file_upload', req, { timeoutTier: 'heavy', idempotent: req.action === 'status' }),
    ) : undefined,
    // The stock daemon invokes a LOCAL executable. No implicit SSH or peer fallback.
    compileLogMode: route.watchCompileLog ? 'stream' : 'receipt',
    compile: origin.kind === 'local' || (transport && binding.executionHostLatex) ? async (filePath, engine, log, signal) => {
      assertCurrent(); signal?.throwIfAborted();
      const requestId = crypto.randomUUID();
      let running = true, streamed = false;
      const off = route.watchCompileLog?.(requestId, line => {
        if (!running || signal?.aborted) return;
        assertCurrent(); streamed = true; log(line);
      });
      const stop = () => { if (running) { running = false; off?.(); } };
      signal?.addEventListener('abort', stop, { once: true });
      try {
        const raw = await call('compile_workspace_latex', { filePath, engine, ...(off ? { requestId } : {}) }, { timeoutTier: 'long', signal });
        const result = raw as { pdfBase64?: string; log?: string } | null;
        if (!streamed && typeof result?.log === 'string') log(result.log);
        if (!result?.pdfBase64) throw new Error('Compiler returned no PDF');
        return fromBase64(result.pdfBase64);
      } finally {
        signal?.removeEventListener('abort', stop); stop();
      }
    } : undefined,
    ai: (binding.editorAi ?? origin.kind === 'local') ? {
      listen: (event, fn) => { assertCurrent(); return route.listen('editor-ai://' + event, fn); },
      start: async (requestId, prompt) => { await call('editor_ai_stream', { requestId, prompt }); },
      cancel: async requestId => { await call('editor_ai_cancel', { requestId }); },
    } : undefined,
  };
}
