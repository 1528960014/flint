import type { WorkflowDraftRecord } from './types';

type Write<T> = (snapshot: T, isLatest: () => boolean) => Promise<WorkflowDraftRecord>;

/** One lane per draft. A flush joins the entire drain, not just its first RPC. */
export class DraftSaveQueue<T> {
  revision = 0;
  pending?: T;
  flight?: Promise<WorkflowDraftRecord>;

  stage(snapshot: T) {
    this.revision += 1;
    this.pending = snapshot;
  }

  clear() {
    this.revision += 1;
    this.pending = undefined;
  }

  flush(write: Write<T>): Promise<WorkflowDraftRecord> {
    if (!this.flight) this.flight = this.drain(write);
    return this.flight;
  }

  private async drain(write: Write<T>): Promise<WorkflowDraftRecord> {
    try {
      while (this.pending) {
        const revision = this.revision;
        const isLatest = () => revision === this.revision;
        try {
          const saved = await write(this.pending, isLatest);
          if (isLatest()) this.pending = undefined;
          if (!this.pending) return saved;
        } catch (error) {
          // Retry only with a newer snapshot. Leave a failed latest edit dirty.
          if (isLatest() || !this.pending) throw error;
        }
      }
      throw new Error('No draft changes to save');
    } finally {
      this.flight = undefined;
    }
  }
}
