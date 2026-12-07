import type { DeviceSurfaceId } from '@/infrastructure/peer-device/deviceSurface';
import type { Session } from '../types/flow-chat';
import type { SessionNavStatus, SessionNavStatusKind } from './sessionNavStatus';

interface Entry {
  /** Metadata-only shell (dialogTurns stripped so evicted transcripts are never pinned). */
  session: Session;
  status: SessionNavStatus;
  lastKnownKind?: SessionNavStatusKind;
  sortTimestamp: number;
  navFingerprint: string;
}

function stripSessionTranscriptForNav(session: Session): Session {
  if (!session.dialogTurns || session.dialogTurns.length === 0) return session;
  return { ...session, dialogTurns: [] };
}

/**
 * Compact fingerprint of every Session field that `deriveSessionNavStatus` or
 * `SessionNavOrdering` inspects. Streaming text/thinking chunks only mutate
 * item text and `lastActiveAt`, leaving this fingerprint unchanged so the nav
 * service can skip `publish()` + `deriveSessionNavStatus()` on hot chunks.
 */
function computeNavFingerprint(session: Session): string {
  const turns = session.dialogTurns;
  const turnCount = turns ? turns.length : 0;
  let tailSummary = '';
  if (turnCount > 0) {
    const lastTurn = turns[turnCount - 1];
    const rounds = lastTurn.modelRounds;
    const roundCount = rounds ? rounds.length : 0;
    let pendingTools = 0;
    let askQuestions = 0;
    if (
      lastTurn.status === 'pending' ||
      lastTurn.status === 'processing' ||
      lastTurn.status === 'finishing' ||
      lastTurn.status === 'image_analyzing'
    ) {
      for (let r = 0; r < roundCount; r += 1) {
        const items = rounds[r].items;
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (item.type === 'tool') {
            if (item.status === 'pending_confirmation') pendingTools += 1;
            else if (
              item.toolName === 'AskUserQuestion' &&
              item.status !== 'completed' &&
              item.status !== 'error' &&
              item.status !== 'cancelled' &&
              item.status !== 'rejected'
            ) {
              askQuestions += 1;
            }
          }
        }
      }
    }
    const lastRound = roundCount > 0 ? rounds[roundCount - 1] : undefined;
    tailSummary = `${lastTurn.id}:${lastTurn.status}:${roundCount}:${lastRound?.id ?? ''}:${lastRound?.status ?? ''}:${lastRound?.items?.length ?? 0}:${pendingTools}:${askQuestions}:${lastTurn.recoveryEpoch ?? ''}:${lastTurn.recovery?.executionGeneration ?? ''}`;
  }
  return [
    session.status,
    session.historyState ?? '',
    String(session.hasUnreadCompletion ?? ''),
    String(session.needsUserAttention ?? ''),
    String(session.lastFinishedAt ?? ''),
    String(session.createdAt ?? ''),
    String(session.isTransient ?? ''),
    String(session.isHistorical ?? ''),
    session.error ?? '',
    session.workspaceId ?? '',
    session.projectWorkspaceId ?? '',
    session.config?.workspaceId ?? '',
    session.draft?.phase ?? '',
    session.config?.dispatchJobId ?? '',
    session.config?.dispatchJobState ?? '',
    String(turnCount),
    tailSummary,
  ].join('|');
}

/** Navigation recency is a view projection, independent of selection and transcript writes. */
export class SessionNavOrdering {
  private surfaces = new Map<DeviceSurfaceId, Map<string, Entry>>();
  private latestTimestamps = new Map<DeviceSurfaceId, number>();
  /** Weakly maps a live Session reference to the latest Entry observed for it. */
  private sessionToEntry = new WeakMap<Session, Entry>();

  get(surfaceId: DeviceSurfaceId, sessionId: string): Readonly<Entry> | undefined {
    return this.surfaces.get(surfaceId)?.get(sessionId);
  }

  matchesSession(surfaceId: DeviceSurfaceId, sessionId: string, session: Session): boolean {
    const entry = this.surfaces.get(surfaceId)?.get(sessionId);
    if (!entry) return false;
    if (entry.session === session || this.sessionToEntry.get(session) === entry) {
      return true;
    }
    if (entry.navFingerprint === computeNavFingerprint(session)) {
      this.sessionToEntry.set(session, entry);
      return true;
    }
    return false;
  }

  sessionIds(surfaceId: DeviceSurfaceId): Iterable<string> {
    return this.surfaces.get(surfaceId)?.keys() ?? [];
  }

  observe(surfaceId: DeviceSurfaceId, session: Session, status: SessionNavStatus, now = Date.now()): boolean {
    let entries = this.surfaces.get(surfaceId);
    if (!entries) this.surfaces.set(surfaceId, entries = new Map());
    const previous = entries.get(session.sessionId);
    // Capture historical recency once. Hydration, read receipts, title changes,
    // streaming and completion must never become new navigation activity.
    let sortTimestamp = previous?.sortTimestamp ?? session.lastFinishedAt ?? session.createdAt;
    if (status.kind === 'running' && previous?.lastKnownKind && previous.lastKnownKind !== 'running') {
      // Keep consecutive starts ordered even within one clock tick or after a clock adjustment.
      sortTimestamp = Math.max(now, (this.latestTimestamps.get(surfaceId) ?? sortTimestamp) + 1);
    }
    this.latestTimestamps.set(surfaceId, Math.max(this.latestTimestamps.get(surfaceId) ?? 0, sortTimestamp));
    const nextEntry: Entry = {
      session: stripSessionTranscriptForNav(session),
      status,
      sortTimestamp,
      // Losing connectivity is not an execution transition. A running session
      // must not jump again when the same host snapshot becomes available.
      lastKnownKind: status.kind === 'syncing' ? previous?.lastKnownKind : status.kind,
      navFingerprint: computeNavFingerprint(session),
    };
    entries.set(session.sessionId, nextEntry);
    this.sessionToEntry.set(session, nextEntry);
    return !previous || previous.sortTimestamp !== sortTimestamp
      || (previous.status.kind === 'running') !== (status.kind === 'running');
  }

  delete(surfaceId: DeviceSurfaceId, sessionId: string): boolean {
    return this.surfaces.get(surfaceId)?.delete(sessionId) ?? false;
  }

  clearSurface(surfaceId: DeviceSurfaceId): void {
    this.surfaces.delete(surfaceId);
    this.latestTimestamps.delete(surfaceId);
  }

  clear(): void {
    this.surfaces.clear();
    this.latestTimestamps.clear();
  }
}
