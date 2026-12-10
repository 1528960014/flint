import { terminalDomain } from '@/daemon-sdk/domains/terminal';

import { matchesSshPty, sshPtyRequest, type ScopedPtyTarget } from './sshPtyTarget';

export type { ScopedPtyTarget } from './sshPtyTarget';

/** A user-requested PTY service check, NOT a speculative shell fallback.
 * Both standalone implementations guard a nonempty connectionId before local
 * shell selection. Older daemons reject; K can return the matching SSH lease.
 * No input is sent; dispose the one minted session before reporting readiness. */
export async function probeRemotePty(target: ScopedPtyTarget, signal: AbortSignal,
  port: Pick<typeof terminalDomain, 'create' | 'close'> = terminalDomain): Promise<void> {
  if (signal.aborted) throw new Error('工作区已切换');
  const request = sshPtyRequest(target, { cols: 80, rows: 24 });
  const { sessionId } = request;
  let owned = false;
  try {
    const receipt = await port.create({ ...request, title: 'SSH · PTY 能力验证' });
    owned = receipt.id === sessionId;
    if (signal.aborted || !receipt.alive || !matchesSshPty(receipt, request)) {
      throw new Error('未确认远端 PTY');
    }
  } finally {
    // A late result still has an owner. Do not close any ID supplied by an unrelated receipt.
    if (owned) await port.close(sessionId);
  }
  if (signal.aborted) throw new Error('工作区已切换');
}
