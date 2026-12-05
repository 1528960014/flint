// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createScrollProtocol, type ScrollCompletionEvent } from './scrollProtocol';
import {
  resetFlowChatRenderingPolicy,
  updateFlowChatRenderingPolicy,
} from '../../services/streamScheduler';
import { diagnostics } from '@/infrastructure/diagnostics';

describe('scrollProtocol (anchor registry, two-phase requests, suppression)', () => {
  beforeEach(() => {
    resetFlowChatRenderingPolicy();
    diagnostics.resetForTests();
  });

  afterEach(() => {
    resetFlowChatRenderingPolicy();
    diagnostics.resetForTests();
  });

  it('resolves the closest and highest-priority registered anchor candidate', () => {
    const protocol = createScrollProtocol();
    const detached = vi.fn();

    const unreg1 = protocol.anchors.registerAnchorCandidate({
      id: 'turn-1',
      priority: 1,
      getOffsetTop: () => 200,
      onDetached: detached,
    });
    protocol.anchors.registerAnchorCandidate({
      id: 'turn-2',
      priority: 2,
      getOffsetTop: () => 510,
    });

    expect(protocol.anchors.resolveBestAnchor(500)?.id).toBe('turn-2');
    expect(protocol.anchors.resolveBestAnchor(190)?.id).toBe('turn-1');

    unreg1();
    expect(detached).toHaveBeenCalledTimes(1);
    expect(protocol.anchors.getCandidateCount()).toBe(1);
  });

  it('arbitrates two-phase scroll requests by priority and emits completion telemetry', () => {
    const protocol = createScrollProtocol();
    const completions: ScrollCompletionEvent[] = [];
    protocol.onDidComplete((e) => completions.push(e));

    const first = protocol.requestScroll({
      targetId: 'tail',
      reason: 'follow-output',
    });
    expect(first.accepted).toBe(true);

    // Higher-priority user turn jump supersedes passive follow-output
    const second = protocol.requestScroll({
      targetId: 'turn-7',
      reason: 'scroll-to-turn',
      align: 'start',
    });
    expect(second.accepted).toBe(true);
    expect(completions).toHaveLength(1);
    expect(completions[0]?.outcome).toBe('cancelled');

    // Lower-priority follow-output cannot interrupt an active scroll-to-turn
    const third = protocol.requestScroll({
      targetId: 'tail',
      reason: 'follow-output',
    });
    expect(third.accepted).toBe(false);
    expect(third.outcome).toBe('cancelled');

    expect(protocol.completeScroll(second.request.requestId, 'completed', 840)).toBe(true);
    expect(completions.at(-1)?.actualScrollTop).toBe(840);
    expect(diagnostics.getHistogramSummary('scroll.request.scroll-to-turn')?.count).toBe(1);
  });

  it('suppresses selection-change scroll offsets when policy is enabled and honors active guards', () => {
    const protocol = createScrollProtocol();

    const blocked = protocol.requestScroll({
      targetId: 'turn-3',
      reason: 'selection-change',
    });
    expect(blocked.accepted).toBe(false);
    expect(blocked.outcome).toBe('suppressed');

    updateFlowChatRenderingPolicy({ suppressOffsetChangeForSelectionChange: false });
    const allowed = protocol.requestScroll({
      targetId: 'turn-3',
      reason: 'selection-change',
    });
    expect(allowed.accepted).toBe(true);
    protocol.completeScroll(allowed.request.requestId);

    const releaseResize = protocol.suppression.suppress('composer-resize');
    const suppressedFollow = protocol.requestScroll({
      targetId: 'tail',
      reason: 'follow-output',
    });
    expect(suppressedFollow.accepted).toBe(false);
    expect(suppressedFollow.outcome).toBe('suppressed');

    // Explicit jump-to-latest is not blocked by passive composer-resize
    const explicitJump = protocol.requestScroll({
      targetId: 'tail',
      reason: 'jump-to-latest',
    });
    expect(explicitJump.accepted).toBe(true);
    releaseResize();
  });
});
