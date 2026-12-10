import type {
  JournalEventRecord,
  RestoredSessionView,
  SessionEventBackfillRequest,
  SessionEventBackfillResult,
  SessionInteractionSnapshot,
} from './types/session';

export interface BackfillTransport {
  loadEventBackfill(
    request: SessionEventBackfillRequest,
    signal?: AbortSignal,
  ): Promise<SessionEventBackfillResult>;
  restoreView(sessionId: string, signal?: AbortSignal): Promise<RestoredSessionView>;
}

export interface SessionWatermark {
  streamId: string;
  cursor: number;
}

export interface BackfillReconcileCallbacks {
  getWatermark(sessionId: string): SessionWatermark | null;
  applyDelta(
    sessionId: string,
    payload: {
      streamId: string;
      cursor: number;
      events: JournalEventRecord[];
      interactionSnapshot?: SessionInteractionSnapshot | null;
    },
  ): void;
  applySnapshot(sessionId: string, view: RestoredSessionView): void;
}

export type BackfillReconcileOutcome =
  | { kind: 'delta'; streamId: string; cursor: number; eventCount: number }
  | { kind: 'snapshot'; streamId?: string; cursor?: number }
  | { kind: 'skipped'; reason: 'no_watermark' | 'obsolete' };

/**
 * Coordinates (streamId, cursor) incremental journal replay via
 * `load_session_event_backfill`, falling back atomically to
 * `restore_session_view` when the daemon signals `snapshotRequired`.
 * Deduplicates concurrent reconciliations per sessionId.
 */
export class SessionBackfillReconciler {
  private readonly transport: BackfillTransport;
  private readonly inFlight = new Map<string, {
    task: Promise<BackfillReconcileOutcome>;
    signal?: AbortSignal;
  }>();

  constructor(transport: BackfillTransport) {
    this.transport = transport;
  }

  reconcile(
    sessionId: string,
    callbacks: BackfillReconcileCallbacks,
    signal?: AbortSignal,
  ): Promise<BackfillReconcileOutcome> {
    const existing = this.inFlight.get(sessionId);
    if (existing && !existing.signal?.aborted) {
      return existing.task;
    }

    const task = this.runReconcile(sessionId, callbacks, signal).finally(() => {
      if (this.inFlight.get(sessionId)?.task === task) {
        this.inFlight.delete(sessionId);
      }
    });
    this.inFlight.set(sessionId, { task, signal });
    return task;
  }

  private async runReconcile(
    sessionId: string,
    callbacks: BackfillReconcileCallbacks,
    signal?: AbortSignal,
  ): Promise<BackfillReconcileOutcome> {
    signal?.throwIfAborted();
    const watermark = callbacks.getWatermark(sessionId);
    if (!watermark || !watermark.streamId) {
      return { kind: 'skipped', reason: 'no_watermark' };
    }

    const result = await this.transport.loadEventBackfill(
      {
        sessionId,
        streamId: watermark.streamId,
        cursor: watermark.cursor,
      },
      signal,
    );

    // A transport can settle even after cancellation (including after stop/start).
    // Never let that response overwrite a newer restore or a different daemon epoch.
    const stillCurrent = () => {
      signal?.throwIfAborted();
      const current = callbacks.getWatermark(sessionId);
      return current?.streamId === watermark.streamId && current.cursor === watermark.cursor;
    };
    if (!stillCurrent()) return { kind: 'skipped', reason: 'obsolete' };

    if (result.kind === 'delta') {
      if (result.streamId !== watermark.streamId || result.cursor < watermark.cursor) {
        return { kind: 'skipped', reason: 'obsolete' };
      }
      const events = result.cursor === watermark.cursor ? [] : result.events;
      callbacks.applyDelta(sessionId, {
        streamId: result.streamId,
        cursor: result.cursor,
        events,
        interactionSnapshot: result.interactionSnapshot ?? null,
      });
      return {
        kind: 'delta',
        streamId: result.streamId,
        cursor: result.cursor,
        eventCount: events.length,
      };
    }

    const snapshot = await this.transport.restoreView(sessionId, signal);
    if (!stillCurrent() || snapshot.sessionId !== sessionId ||
        (snapshot.streamId === watermark.streamId && snapshot.cursor !== undefined && snapshot.cursor < watermark.cursor)) {
      return { kind: 'skipped', reason: 'obsolete' };
    }
    callbacks.applySnapshot(sessionId, snapshot);
    return {
      kind: 'snapshot',
      streamId: snapshot.streamId,
      cursor: snapshot.cursor,
    };
  }
}
