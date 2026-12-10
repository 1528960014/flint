import { daemonEventStream, type DaemonEventStream } from '../eventStream';
import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type {
  CreateTerminalRequest,
  TerminalHistoryPage,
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
    workspaceId: str(r.workspaceId),
    initialCwd: str(r.initialCwd),
    pid: r.pid === null ? null : num(r.pid),
    status: str(r.status),
    connectionId: str(r.connectionId),
    source: str(r.source),
    alive: typeof r.alive === 'boolean' ? r.alive : !['exited', 'closed', 'stopped'].includes(st),
  };
}

export function createTerminalDomain(
  rpc: DaemonRpcClient = daemonRpc,
  events: DaemonEventStream = daemonEventStream,
) {
  const getHistoryPage = (sessionId: string, afterOffset?: number, signal?: AbortSignal) =>
    rpc.invoke<TerminalHistoryPage>(
      'terminal_get_history',
      { sessionId, ...(afterOffset !== undefined ? { afterOffset } : {}) },
      { timeoutTier: 'fast', idempotent: true, quiet: true, signal },
    );

  // These replay channels are notifications, not inline PTY data. The latter
  // is carried by terminal_event/Data; replay readers use the byte offset.
  const listenForId = (name: 'terminal-output' | 'terminal-closed', listener: (id: string) => void) =>
    events.listen<unknown>(name, raw => {
      const id = str(rec(raw).terminal_id);
      if (id) listener(id);
    });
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
            sessionId: request.sessionId,
            workspaceId: request.workspaceId ?? undefined,
            hostWorkspaceTarget: request.hostWorkspaceTarget,
            connectionId: request.connectionId,
            shellId: request.shellId,
            env: request.env,
            source: request.source,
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
    onOutput: (listener: (id: string) => void) => listenForId('terminal-output', listener),
    onClosed: (listener: (id: string) => void) => listenForId('terminal-closed', listener),
    getHistoryPage,
    // Retain the text-only convenience for callers that do not replay by cursor.
    async getHistory(
      sessionId: string,
      afterOffset?: number,
      signal?: AbortSignal,
    ): Promise<string> {
      const res = await getHistoryPage(sessionId, afterOffset, signal);
      return typeof res?.data === 'string' ? res.data : '';
    },
  };
}

export const terminalDomain = createTerminalDomain();
