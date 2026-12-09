import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  CreateTerminalRequest,
  TerminalSessionSummary,
  TerminalShellInfo,
} from '../types/terminal';

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' ? (v as Rec) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function normalizeTerminalSession(raw: unknown): TerminalSessionSummary {
  const r = rec(raw);
  const st = (str(r.status) ?? '').toLowerCase();
  return {
    id: str(r.id) ?? '',
    title: str(r.title) ?? str(r.name) ?? 'Terminal',
    cwd: str(r.cwd) ?? '',
    shell: str(r.shell) ?? str(r.shellType) ?? 'shell',
    cols: num(r.cols) ?? 80,
    rows: num(r.rows) ?? 24,
    alive: typeof r.alive === 'boolean' ? r.alive : st !== 'exited' && st !== 'closed',
  };
}

export function createTerminalDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    getShells(signal?: AbortSignal): Promise<TerminalShellInfo[]> {
      return rpc.invoke<TerminalShellInfo[]>('terminal_get_shells', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    async list(
      workspaceIdOrSignal?: string | AbortSignal | null,
      signal?: AbortSignal,
    ): Promise<TerminalSessionSummary[]> {
      const workspaceId = typeof workspaceIdOrSignal === 'string' ? workspaceIdOrSignal : undefined;
      const effectiveSignal =
        workspaceIdOrSignal instanceof AbortSignal ? workspaceIdOrSignal : signal;
      const raw = await rpc.invoke<unknown[]>(
        'terminal_list',
        workspaceId ? { workspaceId } : undefined,
        {
          timeoutTier: 'fast',
          idempotent: true,
          signal: effectiveSignal,
        },
      );
      return Array.isArray(raw) ? raw.map(normalizeTerminalSession).filter(t => Boolean(t.id)) : [];
    },
    async create(request: CreateTerminalRequest): Promise<TerminalSessionSummary> {
      const raw = await rpc.invoke<unknown>(
        'terminal_create',
        {
          request: {
            workspaceId: request.workspaceId ?? undefined,
            name: request.title,
            workingDirectory: request.cwd,
            shellType: request.shell,
            cols: request.cols ?? 80,
            rows: request.rows ?? 24,
          },
        },
        { timeoutTier: 'standard', idempotent: false },
      );
      return normalizeTerminalSession(raw);
    },
    write(sessionId: string, data: string): Promise<void> {
      return rpc.invoke<void>(
        'terminal_write',
        { sessionId, data },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    resize(sessionId: string, cols: number, rows: number): Promise<void> {
      return rpc.invoke<void>(
        'terminal_resize',
        { sessionId, cols, rows },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    close(sessionId: string): Promise<void> {
      return rpc.invoke<void>(
        'terminal_close',
        { sessionId },
        { timeoutTier: 'standard', idempotent: false },
      );
    },
    interrupt(sessionId: string): Promise<void> {
      return rpc.invoke<void>(
        'terminal_interrupt',
        { sessionId },
        { timeoutTier: 'fast', idempotent: false },
      );
    },
    async getHistory(
      sessionId: string,
      afterOffset?: number,
      signal?: AbortSignal,
    ): Promise<string> {
      const res = await rpc.invoke<{ data?: string }>(
        'terminal_get_history',
        { sessionId, ...(afterOffset !== undefined ? { afterOffset } : {}) },
        { timeoutTier: 'fast', idempotent: true, quiet: true, signal },
      );
      return typeof res?.data === 'string' ? res.data : '';
    },
  };
}

export const terminalDomain = createTerminalDomain();
