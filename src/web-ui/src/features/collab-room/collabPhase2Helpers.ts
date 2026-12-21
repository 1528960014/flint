/**
 * Phase 2 timeline payload parsers.
 *
 * Timeline events arrive as loosely-typed `Record<string, unknown>` bags
 * (forward-compatible ledger payloads). These helpers turn the Phase 2 event
 * kinds into typed view models, returning `null` for anything malformed so the
 * message list can fall back to the generic degraded rendering instead of
 * crashing on hostile or truncated payloads.
 */

import type {
  RoomAutopilotStatus,
  RoomHandoffStatus,
  RoomItemNote,
  RoomItemStatus,
  RoomWorktreeView,
} from './types';

// ---- strict scalar readers -------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(source: Record<string, unknown>, key: string): string | null {
  const raw = source[key];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

function readOptionalString(source: Record<string, unknown>, key: string): string | null {
  const raw = source[key];
  if (typeof raw !== 'string') return null;
  return raw.length > 0 ? raw : null;
}

function readStringArray(source: Record<string, unknown>, key: string): string[] {
  const raw = source[key];
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function readNumber(source: Record<string, unknown>, key: string): number | null {
  const raw = source[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

// ---- artifact.ref ----------------------------------------------------------

/** Parsed `artifact.ref` payload for the delivery card. */
export interface ArtifactRefData {
  threadId: string | null;
  gitRemoteRef: string | null;
  branch: string | null;
  commitSha: string | null;
  diffStats: string | null;
  summary: string;
  relativePaths: string[];
  senderAgentId: string | null;
}

export function parseArtifactRefData(data: unknown): ArtifactRefData | null {
  const source = asRecord(data);
  if (!source) return null;
  const summary = readString(source, 'summary');
  if (!summary) return null;
  return {
    threadId: readOptionalString(source, 'threadId'),
    gitRemoteRef: readOptionalString(source, 'gitRemoteRef'),
    branch: readOptionalString(source, 'branch'),
    commitSha: readOptionalString(source, 'commitSha'),
    diffStats: readOptionalString(source, 'diffStats'),
    summary,
    relativePaths: readStringArray(source, 'relativePaths'),
    senderAgentId: readOptionalString(source, 'senderAgentId'),
  };
}

// ---- item.op ---------------------------------------------------------------

const ITEM_OP_ACTIONS = new Set(['add', 'assign', 'status', 'comment', 'close']);
const ITEM_STATUSES = new Set(['planned', 'in_progress', 'review', 'done']);

/** Parsed `item.op` payload for the system-activity strip. */
export interface ItemOpData {
  action: string;
  itemId: string;
  title: string | null;
  status: RoomItemStatus | null;
  assignee: string | null;
  note: string | null;
}

export function parseItemOpData(data: unknown): ItemOpData | null {
  const source = asRecord(data);
  if (!source) return null;
  const action = readString(source, 'action');
  const itemId = readString(source, 'itemId');
  if (!action || !itemId || !ITEM_OP_ACTIONS.has(action)) return null;
  const status = readOptionalString(source, 'status');
  return {
    action,
    itemId,
    title: readOptionalString(source, 'title'),
    status: status && ITEM_STATUSES.has(status) ? (status as RoomItemStatus) : null,
    assignee: readOptionalString(source, 'assignee'),
    note: readOptionalString(source, 'note'),
  };
}

// ---- handoff.dispatch / handoff.ack ---------------------------------------

/** Parsed `handoff.dispatch` payload for the handoff card. */
export interface HandoffDispatchData {
  handoffId: string;
  autopilotRunId: string;
  hopIndex: number;
  targetAgentId: string;
  objective: string;
  expectedAction: string;
  doneCriteria: string[];
  summary: string;
  artifactRefs: string[];
}

const HANDOFF_ACK_STATUSES = new Set(['claimed', 'completed', 'rejected', 'yielded']);

export function parseHandoffDispatchData(data: unknown): HandoffDispatchData | null {
  const source = asRecord(data);
  if (!source) return null;
  const handoffId = readString(source, 'handoffId');
  const autopilotRunId = readString(source, 'autopilotRunId');
  const targetAgentId = readString(source, 'targetAgentId');
  const objective = readString(source, 'objective');
  if (!handoffId || !autopilotRunId || !targetAgentId || !objective) return null;
  const hopIndex = readNumber(source, 'hopIndex');
  return {
    handoffId,
    autopilotRunId,
    hopIndex: hopIndex ?? 0,
    targetAgentId,
    objective,
    expectedAction: readOptionalString(source, 'expectedAction') ?? '',
    doneCriteria: readStringArray(source, 'doneCriteria'),
    summary: readOptionalString(source, 'summary') ?? '',
    artifactRefs: readStringArray(source, 'artifactRefs'),
  };
}

/** Parsed `handoff.ack` payload. */
export interface HandoffAckData {
  handoffId: string;
  status: Exclude<RoomHandoffStatus, 'dispatched'>;
  note: string | null;
}

export function parseHandoffAckData(data: unknown): HandoffAckData | null {
  const source = asRecord(data);
  if (!source) return null;
  const handoffId = readString(source, 'handoffId');
  const status = readString(source, 'status');
  if (!handoffId || !status || !HANDOFF_ACK_STATUSES.has(status)) return null;
  return {
    handoffId,
    status: status as HandoffAckData['status'],
    note: readOptionalString(source, 'note'),
  };
}

// ---- autopilot.control -----------------------------------------------------

const AUTOPILOT_ACTIONS = new Set(['start', 'pause', 'resume', 'stop']);

/** Parsed `autopilot.control` payload for the system-activity strip. */
export interface AutopilotControlData {
  autopilotRunId: string;
  action: string;
  maxHandoffHops: number | null;
  goal: string | null;
}

export function parseAutopilotControlData(data: unknown): AutopilotControlData | null {
  const source = asRecord(data);
  if (!source) return null;
  const autopilotRunId = readString(source, 'autopilotRunId');
  const action = readString(source, 'action');
  if (!autopilotRunId || !action || !AUTOPILOT_ACTIONS.has(action)) return null;
  return {
    autopilotRunId,
    action,
    maxHandoffHops: readNumber(source, 'maxHandoffHops'),
    goal: readOptionalString(source, 'goal'),
  };
}

// ---- projection normalizers ------------------------------------------------

const AUTOPILOT_STATUSES = new Set([
  'idle',
  'running',
  'paused_for_human',
  'completed',
  'stopped',
]);

/** Normalize an untyped autopilot projection into a typed state (or null). */
export function normalizeAutopilotState(
  value: unknown,
): import('./types').RoomAutopilotStateView | null {
  const source = asRecord(value);
  if (!source) return null;
  const autopilotRunId = readString(source, 'autopilotRunId');
  const status = readString(source, 'status');
  if (!autopilotRunId || !status || !AUTOPILOT_STATUSES.has(status)) return null;
  return {
    autopilotRunId,
    status: status as RoomAutopilotStatus,
    goal: readOptionalString(source, 'goal'),
    maxHandoffHops: readNumber(source, 'maxHandoffHops') ?? 0,
    currentHop: readNumber(source, 'currentHop') ?? 0,
    stagnationCount: readNumber(source, 'stagnationCount') ?? 0,
    pauseReason: readOptionalString(source, 'pauseReason'),
    updatedAt: readNumber(source, 'updatedAt') ?? 0,
  };
}

/** Normalize an untyped worktree projection into a typed view (or null). */
export function normalizeWorktreeView(value: unknown): RoomWorktreeView | null {
  const source = asRecord(value);
  if (!source) return null;
  const roomId = readString(source, 'roomId');
  const worktreeId = readString(source, 'worktreeId');
  const worktreePath = readString(source, 'worktreePath');
  const branch = readString(source, 'branch');
  const repoRoot = readString(source, 'repoRoot');
  if (!roomId || !worktreeId || !worktreePath || !branch || !repoRoot) return null;
  return {
    roomId,
    worktreeId,
    worktreePath,
    branch,
    headSha: readOptionalString(source, 'headSha'),
    dirty: source.dirty === true,
    aheadCount: readNumber(source, 'aheadCount'),
    repoRoot,
  };
}

/** Normalize `collab_worktree_status` wire payloads (array, or legacy single object / null). */
export function normalizeWorktreeList(value: unknown): RoomWorktreeView[] {
  if (Array.isArray(value)) {
    return value
      .map(entry => normalizeWorktreeView(entry))
      .filter((entry): entry is RoomWorktreeView => entry !== null);
  }
  const single = normalizeWorktreeView(value);
  return single ? [single] : [];
}

/** Normalize `RoomItemView.notes` (structured array, or legacy plain-text lines / malformed). */
export function normalizeItemNotes(value: unknown, fallbackTimestamp = 0): RoomItemNote[] {
  if (Array.isArray(value)) {
    const out: RoomItemNote[] = [];
    for (const entry of value) {
      if (typeof entry === 'string') {
        const body = entry.trim();
        if (body) out.push({ author: 'legacy', body, createdAt: fallbackTimestamp });
        continue;
      }
      const record = asRecord(entry);
      if (!record) continue;
      const body = readString(record, 'body');
      if (!body) continue;
      out.push({
        author: readOptionalString(record, 'author') ?? 'unknown',
        body,
        createdAt: readNumber(record, 'createdAt') ?? fallbackTimestamp,
      });
    }
    return out;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) return normalizeItemNotes(parsed, fallbackTimestamp);
      } catch {
        // Fall through to legacy newline splitting.
      }
    }
    return trimmed
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .map(body => ({ author: 'legacy', body, createdAt: fallbackTimestamp }));
  }
  return [];
}

// ---- timeline kind helpers -------------------------------------------------

/** Timeline kinds rendered as Phase 2 cards/strips (never filtered out). */
export const PHASE2_TIMELINE_KINDS = [
  'artifact.ref',
  'item.op',
  'handoff.dispatch',
  'handoff.ack',
  'autopilot.control',
] as const;

export type Phase2TimelineKind = (typeof PHASE2_TIMELINE_KINDS)[number];

export function isPhase2TimelineKind(kind: string): kind is Phase2TimelineKind {
  return (PHASE2_TIMELINE_KINDS as readonly string[]).includes(kind);
}

/** Short display form of a git commit sha (`abcdef1234...` -> `abcdef1`). */
export function shortCommitSha(sha: string | null | undefined): string | null {
  if (!sha) return null;
  const trimmed = sha.trim();
  return trimmed.length > 7 ? trimmed.slice(0, 7) : trimmed;
}

/** Parse a free-form capability tag list from a comma/space separated input. */
export function parseCapabilityTags(input: string): string[] {
  return Array.from(
    new Set(
      input
        .split(/[,\s]+/)
        .map(tag => tag.trim())
        .filter(tag => tag.length > 0),
    ),
  );
}
