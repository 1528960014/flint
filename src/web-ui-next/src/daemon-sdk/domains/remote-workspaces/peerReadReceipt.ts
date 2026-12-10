import { checkSignal, PeerError, record, requiredId, type PeerWire } from './peerWire';

export interface PeerReadAddress {
  readonly deviceId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
}

interface ScopedAddress extends PeerReadAddress {
  readonly rootPath: string;
  readonly connectionId: string | null;
  readonly sshHost?: string;
}

const fields = ['unreadCompletion', 'needsUserAttention'] as const;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Rust serializes SessionMetadata in camelCase (the request wrapper is snake_case).
 * Refuse projections and ambiguous aliases: an absent Option on a real metadata
 * row means cleared; a missing row, list summary or different schema does not. */
function metadata(raw: unknown, address: ScopedAddress) {
  const row = record(raw);
  if (!row) throw new PeerError('unconfirmed');
  if (row.sessionId !== address.sessionId || row.workspaceId !== address.workspaceId) throw new PeerError('identity');
  if (['workspace_id', 'session_id', 'workspace_path', 'remote_connection_id', 'remote_ssh_host',
    'workspace_hostname', 'unread_completion', 'needs_user_attention', 'last_turn', 'custom_metadata'].some(key => key in row)) {
    throw new PeerError('protocol');
  }
  if ((row.workspacePath != null && row.workspacePath !== address.rootPath) ||
      (row.remoteConnectionId != null && row.remoteConnectionId !== address.connectionId) ||
      (row.remoteSshHost != null && row.remoteSshHost !== address.sshHost) ||
      (row.workspaceHostname != null && row.workspaceHostname !== (address.connectionId ? address.sshHost : 'localhost'))) {
    throw new PeerError('identity');
  }
  if (typeof row.sessionName !== 'string' || typeof row.agentType !== 'string' || typeof row.modelName !== 'string' ||
      typeof row.status !== 'string' || ![row.createdAt, row.lastActiveAt, row.turnCount, row.messageCount, row.toolCallCount].every(count) ||
      fields.some(key => row[key] != null && typeof row[key] !== 'string')) throw new PeerError('protocol');
  return row;
}

/** Use the host's unread result, not a synthesized latest turn. A quiet run can
 * be newer than customMetadata.unreadCompletionTarget. Older hosts use lastTurn. */
function clearedMetadata(row: Record<string, unknown>) {
  const cleared = { ...row };
  for (const key of fields) delete cleared[key]; // Option::None, as in the old client
  if (row.unreadCompletion != null) {
    const custom = record(row.customMetadata);
    const turn = record(custom?.unreadCompletionTarget ?? row.lastTurn);
    if ((row.customMetadata != null && !custom) || !turn || !count(turn.turnIndex) ||
        typeof turn.turnId !== 'string' || !turn.turnId.trim() ||
        !['completed', 'error', 'cancelled'].includes(String(turn.status)) ||
        (turn.executionGeneration != null && !count(turn.executionGeneration)) ||
        (turn.recoveryPending != null && typeof turn.recoveryPending !== 'boolean')) throw new PeerError('unconfirmed');
    // Both representations are read by deployed hosts. Neither is in the write mask.
    cleared.lastTurn = turn;
    cleared.customMetadata = { ...custom, unreadCompletionTarget: turn };
  }
  return cleared;
}

/** Internal IO for a negotiated, attached peer. No controller/picker/path fallback,
 * mutation retry or unscoped lookup. A unit save ACK is not the read receipt. */
export async function readBackPeerMarkRead(
  wire: Pick<PeerWire, 'host'>, address: ScopedAddress, signal: AbortSignal, assertCurrent: () => void,
): Promise<PeerReadAddress> {
  const deviceId = requiredId(address.deviceId), workspaceId = requiredId(address.workspaceId);
  const sessionId = requiredId(address.sessionId);
  const fence = () => { checkSignal(signal); assertCurrent(); };
  const load = () => wire.host(deviceId, 'load_persisted_session_metadata', {
    request: { workspace_id: workspaceId, session_id: sessionId },
  }, signal);
  fence();
  const before = await load();
  fence();
  const current = metadata(before, address);
  if (fields.some(key => current[key] != null)) {
    const ack = await wire.host(deviceId, 'save_session_metadata', {
      request: { workspace_id: workspaceId, metadata: clearedMetadata(current), fields },
    }, signal);
    fence();
    // () can be Some(Null) or omitted by the relay's Option<Value> envelope.
    if (ack != null) throw new PeerError('unconfirmed');
  }
  const after = await load();
  fence();
  const confirmed = metadata(after, address);
  if (fields.some(key => confirmed[key] != null)) throw new PeerError('unconfirmed');
  return { deviceId, workspaceId, sessionId };
}
