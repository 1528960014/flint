import { terminalDomain } from '@/daemon-sdk/domains/terminal';
import { daemonEventStream } from '@/daemon-sdk/eventStream';
import type { SurfaceRef } from './peerTypes';
import { isSshPtyTarget, matchesSshPty, sshPtyRequest } from './sshPtyTarget';

export interface RemotePtyScope {
  /** Omitted only by the local-controller settings view. There is no default peer PTY transport. */
  surface?: SurfaceRef;
  epoch?: number;
  connectionId: string | null;
  workspaceId: string | null;
  rootPath: string;
  connected: boolean;
  ptyReady: boolean;
}
type ReadyScope = RemotePtyScope & { connectionId: string; workspaceId: string };

export function canOpenRemotePty(scope: RemotePtyScope): scope is ReadyScope {
  if (scope.surface && (scope.surface.control.kind !== 'local' || scope.surface.execution.kind !== 'ssh' ||
      scope.surface.execution.connectionId !== scope.connectionId)) return false;
  return scope.connected === true && scope.ptyReady === true && isSshPtyTarget(scope);
}

const terminalPort = {
  ...terminalDomain,
  onExit: (fn: (id: string, code?: number) => void) =>
    daemonEventStream.listen<{ terminal_id?: string; exit_code?: number }>('terminal-exit', p => {
      if (typeof p?.terminal_id === 'string') fn(p.terminal_id, p.exit_code);
    }),
  onDisconnect: (fn: () => void) => daemonEventStream.onStateChange(state => {
    if (state !== 'ready') fn();
  }),
};
export type RemotePtyPort = Pick<typeof terminalPort,
  'create' | 'write' | 'resize' | 'close' | 'getHistoryPage' | 'onOutput' | 'onClosed' | 'onExit' | 'onDisconnect'>;

interface PtyObserver {
  output: (data: string) => void;
  ended: (code?: number) => void;
  failed: () => void;
}

/** A renderer owns exactly one freshly minted PTY. Never adopt an ID from list/current-tab. */
export async function openRemotePty(
  scope: RemotePtyScope,
  size: { cols: number; rows: number },
  observer: PtyObserver,
  signal: AbortSignal,
  port: RemotePtyPort = terminalPort,
) {
  if (!canOpenRemotePty(scope) || signal.aborted) throw new Error('尚未确认远程 PTY 能力');
  const request = sshPtyRequest(scope, size);
  const { sessionId } = request;
  const lifetime = new AbortController();
  const subscriptions: Array<() => void> = [];
  let owned = false;
  let verified = false;
  let exited = false;
  let exitCode: number | undefined;
  let closed = false;
  let afterOffset: number | undefined;
  let reading = false;
  let pending = false;
  let writeBuffer = '';
  let writing = false;
  const TERMINAL_RESET = '\x1bc';
  const closeOwned = () => {
    if (owned && !closed) {
      closed = true;
      void port.close(sessionId).catch(() => { /* no retry on another transport */ });
    }
  };
  const dispose = () => {
    writeBuffer = '';
    lifetime.abort();
    verified = false;
    signal.removeEventListener('abort', dispose);
    subscriptions.splice(0).forEach(off => off());
    closeOwned();
  };
  const fail = () => {
    if (!lifetime.signal.aborted) { dispose(); observer.failed(); }
  };
  const finishClosed = () => {
    if (lifetime.signal.aborted) return;
    const alreadyExited = exited;
    exited = true;
    dispose();
    if (!alreadyExited) observer.ended(exitCode);
  };
  const enqueueWrite = (data: string) => {
    if (!data || !verified || exited || lifetime.signal.aborted) return;
    writeBuffer += data;
    if (writing) return;
    writing = true;
    const flushWrites = async () => {
      try {
        while (writeBuffer && verified && !exited && !lifetime.signal.aborted) {
          const chunk = writeBuffer;
          writeBuffer = '';
          await port.write(sessionId, chunk);
        }
      } catch {
        fail();
      } finally {
        writing = false;
      }
    };
    void flushWrites();
  };
  async function drain() {
    if (!verified) return;
    pending = true;
    if (reading) return;
    reading = true;
    try {
      while (verified && pending) {
        pending = false;
        const page = await port.getHistoryPage(sessionId, afterOffset, lifetime.signal);
        if (!verified) return;
        if (page.sessionId !== sessionId || typeof page.data !== 'string' ||
            !Number.isSafeInteger(page.cursor) || !Number.isSafeInteger(page.nextOffset) ||
            page.nextOffset < (afterOffset ?? 0) || page.nextOffset > page.cursor ||
            (page.nextOffset < page.cursor && page.nextOffset === (afterOffset ?? 0))) {
          throw new Error('无效的远端 PTY 回放');
        }
        const chunk = page.truncated ? `${TERMINAL_RESET}${page.data}` : page.data;
        if (chunk) observer.output(chunk);
        afterOffset = page.nextOffset;
        pending ||= afterOffset < page.cursor;
      }
    } catch {
      if (closed) finishClosed();
      else fail();
    } finally {
      reading = false;
      if (closed && !lifetime.signal.aborted) finishClosed();
    }
  }

  signal.addEventListener('abort', dispose, { once: true });
  try {
    subscriptions.push(port.onDisconnect(fail));
    subscriptions.push(port.onOutput(id => { if (id === sessionId) void drain(); }));
    subscriptions.push(port.onExit((id, code) => {
      if (id !== sessionId || exited) return;
      exited = true;
      exitCode = code;
      if (verified) {
        observer.ended(code);
        void drain();
      }
    }));
    subscriptions.push(port.onClosed(id => {
      if (id !== sessionId) return;
      closed = true;
      if (verified) {
        if (!reading) void drain();
      } else {
        // Defer teardown until `create` resolves if the shell exited cleanly right away.
      }
    }));
    const created = await port.create(request);
    // An unscoped receipt, even with a PID, could describe a local shell.
    owned = created.id === sessionId;
    if (!matchesSshPty(created, request) || lifetime.signal.aborted) throw new Error('宿主没有确认所请求的远端终端');
    verified = true;
    if (exited) {
      observer.ended(exitCode);
    } else if (!created.alive) {
      exited = true;
      observer.ended();
    }
    void drain();
    return {
      write(data: string) {
        enqueueWrite(data);
      },
      resize(cols: number, rows: number) {
        if (verified && !exited && cols > 0 && rows > 0) void port.resize(sessionId, cols, rows).catch(fail);
      },
    };
  } catch {
    dispose(); // includes a late, matching receipt after owner teardown
    throw new Error('无法在此 SSH 连接建立已验证的 PTY');
  }
}
