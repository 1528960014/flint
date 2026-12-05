/**
 * Explicit scroll stability protocol (Arc Round 6 pattern):
 *
 * Replaces scattered imperative scrollTo / anchor / suppression flags with:
 * 1. `ScrollAnchorRegistry` — explicit RegisterAnchorCandidate / UnregisterAnchorCandidate
 * 2. `ScrollRequestCoordinator` — two-phase `scrollToItemRequest` -> `onDidComplete`
 *    with priority arbitration, cancellation, and span/histogram telemetry
 * 3. `ScrollSuppressionGuard` — centralized suppression rules
 *    (`suppressOffsetChangeForSelectionChange`, composer resize, attachment expand, etc.)
 */

import {
  recordDiagnosticAction,
  startSpan,
  type ActiveSpan,
} from '@/infrastructure/diagnostics';
import { getFlowChatRenderingPolicy } from '../../services/streamScheduler';

export type ScrollRequestReason =
  | 'jump-to-latest'
  | 'follow-output'
  | 'scroll-to-turn'
  | 'scroll-to-search-match'
  | 'session-open'
  | 'selection-change'
  | 'composer-resize'
  | 'anchor-restore';

export type ScrollAlign = 'start' | 'center' | 'end' | 'auto';
export type ScrollRequestOutcome = 'completed' | 'cancelled' | 'suppressed';

export interface ScrollAnchorCandidate {
  id: string;
  priority: number;
  getOffsetTop: () => number | null;
  onDetached?: () => void;
}

export interface ScrollToItemRequest {
  requestId: number;
  targetId: string;
  align: ScrollAlign;
  reason: ScrollRequestReason;
  behavior: ScrollBehavior;
  priority: number;
  requestedAtMs: number;
}

export interface ScrollCompletionEvent {
  request: ScrollToItemRequest;
  outcome: ScrollRequestOutcome;
  actualScrollTop?: number;
  durationMs: number;
}

export type ScrollSuppressionSource =
  | 'selection-change'
  | 'composer-resize'
  | 'attachment-expand'
  | 'user-drag';

const DEFAULT_REASON_PRIORITY: Record<ScrollRequestReason, number> = {
  'scroll-to-search-match': 90,
  'scroll-to-turn': 85,
  'jump-to-latest': 80,
  'session-open': 70,
  'anchor-restore': 60,
  'follow-output': 40,
  'composer-resize': 20,
  'selection-change': 10,
};

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export class ScrollAnchorRegistry {
  private readonly candidates = new Map<string, ScrollAnchorCandidate>();

  registerAnchorCandidate(candidate: ScrollAnchorCandidate): () => void {
    this.candidates.set(candidate.id, candidate);
    return () => this.unregisterAnchorCandidate(candidate.id);
  }

  unregisterAnchorCandidate(id: string): boolean {
    const existing = this.candidates.get(id);
    if (!existing) return false;
    this.candidates.delete(id);
    existing.onDetached?.();
    return true;
  }

  getCandidateCount(): number {
    return this.candidates.size;
  }

  /**
   * Resolves the best anchor near `viewportTop` by preferring candidates visible
   * at or below the viewport top (minimal positive distance) weighted by priority.
   */
  resolveBestAnchor(viewportTop: number): { id: string; offsetTop: number } | null {
    let best: { id: string; offsetTop: number; score: number } | null = null;

    this.candidates.forEach((candidate) => {
      const offsetTop = candidate.getOffsetTop();
      if (offsetTop === null || !Number.isFinite(offsetTop)) return;
      const distance = Math.abs(offsetTop - viewportTop);
      // Higher priority wins ties; closer to viewportTop is strongly preferred.
      const score = distance - candidate.priority * 4;
      if (!best || score < best.score) {
        best = { id: candidate.id, offsetTop, score };
      }
    });

    if (!best) return null;
    const winner = best as { id: string; offsetTop: number; score: number };
    return { id: winner.id, offsetTop: winner.offsetTop };
  }

  clear(): void {
    this.candidates.clear();
  }
}

export class ScrollSuppressionGuard {
  private readonly activeTokens = new Map<string, ScrollSuppressionSource>();
  private tokenSeq = 0;

  suppress(source: ScrollSuppressionSource): () => void {
    const token = `sup_${++this.tokenSeq}`;
    this.activeTokens.set(token, source);
    return () => {
      this.activeTokens.delete(token);
    };
  }

  getActiveSources(): ScrollSuppressionSource[] {
    return Array.from(new Set(this.activeTokens.values()));
  }

  shouldSuppress(reason: ScrollRequestReason): boolean {
    if (
      reason === 'selection-change' &&
      getFlowChatRenderingPolicy().suppressOffsetChangeForSelectionChange
    ) {
      return true;
    }

    if (this.activeTokens.size === 0) {
      return false;
    }

    // Explicit user navigation overrides passive layout suppressors, except active drag.
    const activeSources = new Set(this.activeTokens.values());
    if (activeSources.has('user-drag') && reason === 'follow-output') {
      return true;
    }
    if (
      (activeSources.has('selection-change') ||
        activeSources.has('composer-resize') ||
        activeSources.has('attachment-expand')) &&
      (reason === 'follow-output' || reason === 'composer-resize' || reason === 'selection-change')
    ) {
      return true;
    }
    return false;
  }

  clear(): void {
    this.activeTokens.clear();
  }
}

export class ScrollRequestCoordinator {
  private requestSeq = 0;
  private activeRequest: ScrollToItemRequest | null = null;
  private activeSpan: ActiveSpan | null = null;
  private readonly completionListeners = new Set<(event: ScrollCompletionEvent) => void>();

  constructor(
    public readonly anchors = new ScrollAnchorRegistry(),
    public readonly suppression = new ScrollSuppressionGuard(),
  ) {}

  onDidComplete(listener: (event: ScrollCompletionEvent) => void): () => void {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }

  getActiveRequest(): ScrollToItemRequest | null {
    return this.activeRequest;
  }

  requestScroll(input: {
    targetId: string;
    reason: ScrollRequestReason;
    align?: ScrollAlign;
    behavior?: ScrollBehavior;
    priority?: number;
  }): { accepted: boolean; request: ScrollToItemRequest; outcome?: ScrollRequestOutcome } {
    const priority = input.priority ?? DEFAULT_REASON_PRIORITY[input.reason];
    const request: ScrollToItemRequest = {
      requestId: ++this.requestSeq,
      targetId: input.targetId,
      align: input.align ?? 'auto',
      reason: input.reason,
      behavior: input.behavior ?? 'auto',
      priority,
      requestedAtMs: nowMs(),
    };

    if (this.suppression.shouldSuppress(input.reason)) {
      this.emitCompletion({
        request,
        outcome: 'suppressed',
        durationMs: 0,
      });
      recordDiagnosticAction('scroll', 'request_suppressed', `${input.reason}:${input.targetId}`);
      return { accepted: false, request, outcome: 'suppressed' };
    }

    if (this.activeRequest) {
      if (this.activeRequest.priority > request.priority) {
        this.emitCompletion({
          request,
          outcome: 'cancelled',
          durationMs: 0,
        });
        return { accepted: false, request, outcome: 'cancelled' };
      }
      this.completeActive('cancelled');
    }

    this.activeRequest = request;
    this.activeSpan = startSpan('scroll', `request.${request.reason}`, {
      detail: request.targetId,
      tags: { align: request.align, priority: request.priority },
    });
    return { accepted: true, request };
  }

  completeScroll(
    requestId: number,
    outcome: ScrollRequestOutcome = 'completed',
    actualScrollTop?: number,
  ): boolean {
    if (!this.activeRequest || this.activeRequest.requestId !== requestId) {
      return false;
    }
    this.completeActive(outcome, actualScrollTop);
    return true;
  }

  cancelActive(): boolean {
    if (!this.activeRequest) return false;
    this.completeActive('cancelled');
    return true;
  }

  private completeActive(outcome: ScrollRequestOutcome, actualScrollTop?: number): void {
    const req = this.activeRequest;
    const span = this.activeSpan;
    this.activeRequest = null;
    this.activeSpan = null;
    if (!req) return;

    const durationMs = Math.max(0, nowMs() - req.requestedAtMs);
    span?.setTag('outcome', outcome);
    span?.end(`${req.targetId} (${outcome})`);

    this.emitCompletion({
      request: req,
      outcome,
      ...(actualScrollTop !== undefined ? { actualScrollTop } : {}),
      durationMs,
    });
  }

  private emitCompletion(event: ScrollCompletionEvent): void {
    this.completionListeners.forEach((listener) => {
      try {
        listener(event);
      } catch {
        // Completion observers must never break scroll execution.
      }
    });
  }

  reset(): void {
    this.cancelActive();
    this.anchors.clear();
    this.suppression.clear();
  }
}

export function createScrollProtocol(): ScrollRequestCoordinator {
  return new ScrollRequestCoordinator();
}
