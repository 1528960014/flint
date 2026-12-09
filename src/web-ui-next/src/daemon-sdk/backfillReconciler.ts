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
  | { kind: 'skipped'; reason: 'no_watermark' };

/**
 * Coordinates (streamId, cursor) incremental journal replay via
 * `load_session_event_backfill`, falling back atomically to
 * `restore_session_view` when the daemon signals `snapshotRequired`.
 * Deduplicates concurrent reconciliations per sessionId.
 */
export class SessionBackfillReconciler {
  private readonly transport: BackfillTransport;
  private readonly inFlight = new Map<string, Promise<BackfillReconcileOutcome>>();

  constructor(transport: BackfillTransport) {
    this.transport = transport;
  }

  reconcile(
    sessionId: string,
    callbacks: BackfillReconcileCallbacks,
    signal?: AbortSignal,
  ): Promise<BackfillReconcileOutcome> {
    const existing = this.inFlight.get(sessionId);
    if (existing) {
      return existing;
    }

    const task = this.runReconcile(sessionId, callbacks, signal).finally(() => {
      if (this.inFlight.get(sessionId) === task) {
        this.inFlight.delete(sessionId);
      }
    });
    this.inFlight.set(sessionId, task);
    return task;
  }

  private async runReconcile(
    sessionId: string,
    callbacks: BackfillReconcileCallbacks,
    signal?: AbortSignal,
  ): Promise<BackfillReconcileOutcome> {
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

    if (result.kind === 'delta') {
      callbacks.applyDelta(sessionId, {
        streamId: result.streamId,
        cursor: result.cursor,
        events: result.events,
        interactionSnapshot: result.interactionSnapshot ?? null,
      });
      return {
        kind: 'delta',
        streamId: result.streamId,
        cursor: result.cursor,
        eventCount: result.events.length,
      };
    }

    const snapshot = await this.transport.restoreView(sessionId, signal);
    callbacks.applySnapshot(sessionId, snapshot);
    return {
      kind: 'snapshot',
      streamId: snapshot.streamId,
      cursor: snapshot.cursor,
    };
  }
}
