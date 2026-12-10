import type { TerminalSessionSummary } from '@/daemon-sdk/types/terminal';

export interface ScopedPtyTarget {
  connectionId: string;
  workspaceId: string;
  rootPath: string;
}

type Candidate = { [K in keyof ScopedPtyTarget]: string | null };

export function isSshPtyTarget(scope: Candidate): scope is ScopedPtyTarget {
  const id = (v: string | null) => typeof v === 'string' && v.length > 0 && v.trim() === v;
  const path = scope.rootPath;
  return id(scope.connectionId) && id(scope.workspaceId) && typeof path === 'string' && path.startsWith('/') &&
    !path.includes('//') && !/[\p{Cc}]/u.test(path) && !path.split('/').some(part => part === '.' || part === '..');
}

/** terminal.rs treats hostWorkspaceTarget as an explicit *host* PTY, even if it
 * has a nested SSH ID. Its remote branch accepts only the top-level connectionId.
 * Allowlist geometry too: a structurally wider size object must not change target. */
export function sshPtyRequest(scope: ScopedPtyTarget, size: { cols: number; rows: number }) {
  if (!isSshPtyTarget(scope) || ![size.cols, size.rows].every(n => Number.isInteger(n) && n > 0 && n <= 65535)) {
    throw new Error('远端工作区或终端尺寸无效');
  }
  return { sessionId: crypto.randomUUID(), connectionId: scope.connectionId, workspaceId: scope.workspaceId,
    cwd: scope.rootPath, cols: size.cols, rows: size.rows };
}

export function matchesSshPty(receipt: TerminalSessionSummary, request: ReturnType<typeof sshPtyRequest>) {
  return receipt.id === request.sessionId && receipt.connectionId === request.connectionId &&
    receipt.workspaceId === request.workspaceId && (receipt.initialCwd ?? receipt.cwd) === request.cwd;
}
