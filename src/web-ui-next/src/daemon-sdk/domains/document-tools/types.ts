/** One immutable execution target per open document. Never resolve against the active tab. */
export interface DocumentOrigin {
  readonly workspaceId: string;
  readonly workspacePath: string;
  readonly surfaceId: string;
  readonly kind: 'local' | 'ssh' | 'peer';
  readonly connectionId?: string;
}
export type LatexEngine = 'pdflatex' | 'xelatex';
export type EditorAiEvent = 'text-chunk' | 'completed' | 'error';
export interface EditorAiPort {
  listen(event: EditorAiEvent, fn: (payload: unknown) => void): () => void;
  start(requestId: string, prompt: string): Promise<void>;
  cancel(requestId: string): Promise<void>;
}
export interface DocumentPort {
  readonly origin: Readonly<DocumentOrigin>;
  assertCurrent(): void;
  read(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** null only for a confirmed absent file. Errors, including disconnect, must reject. */
  readOptional(path: string, signal?: AbortSignal): Promise<Uint8Array | null>;
  /** Atomic SHA-256 compare-and-publish on the execution host. '' means absent, not unconditional. */
  write?(path: string, bytes: Uint8Array, expectedHash: string): Promise<void>;
  /** Stock daemon supplies its log with the final receipt, not a stdout stream. */
  readonly compileLogMode?: 'receipt' | 'stream';
  compile?(path: string, engine: LatexEngine, log: (line: string) => void, signal?: AbortSignal): Promise<Uint8Array>;
  ai?: EditorAiPort;
}
