// @vitest-environment jsdom
/**
 * Chaos & Scale Performance Regression Moat (Lane 13)
 *
 * Stress-tests the real FlowChat frontend projection, virtualizer measurement
 * stabilizer, inactive-view suppression, event batcher, and 20MB+ diff / paste
 * safety boundaries without mocking core data structures.
 *
 * Intended to execute on gpu05 (or via `node scripts/run-chaos-suite.mjs`).
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { activateSurface, LOCAL_SURFACE_ID } from '@/infrastructure/peer-device/deviceSurface';
import {
  createModernFlowChatStore,
  createSessionVirtualItemProjector,
  useActiveSession,
  useVirtualItems,
} from '../store/modernFlowChatStore';
import { ConversationViewProvider } from '../contexts/ConversationViewProvider';
import { ConversationDocumentProjection } from '../timeline/document';
import { FlowChatReaderState } from '../timeline/readerState';
import {
  RetainedViewMemory,
  MAX_RETAINED_SESSION_VIEWS,
} from '../timeline/retainedViewMemory';
import {
  SUBPIXEL_OSCILLATION_EPSILON_PX,
  stabilizeMeasuredRowHeight,
  timelineOverscanRange,
  virtualWindowPaddingPx,
  visibleRowRange,
  type FlowChatVirtualRow,
  type RowOscillationRecord,
} from '../components/modern/useFlowChatVirtualizer';
import { EventBatcher, generateTextChunkKey } from '../services/EventBatcher';
import { computeLineDiff } from '../components/inlineDiffModel';
import {
  shouldPreTruncateForDiff,
  truncateDiffLines,
  truncateForDiff,
} from '../components/inlineDiffTruncation';
import {
  expandLargePastes,
  findOrphanedLargePastePlaceholders,
  splitLargePasteText,
} from '../utils/largePasteMetadata';
import type {
  AnyFlowItem,
  DialogTurn,
  FlowTextItem,
  FlowToolItem,
  ModelRound,
  Session,
} from '../types/flow-chat';
import type { VirtualItem } from '../types/flow-chat-projection';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const hoistedSource = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state = {
    sessions: new Map<string, Session>(),
    activeSessionId: null as string | null,
  };
  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const subscribeSelector = <T,>(
    selector: (current: typeof state) => T,
    listener: (next: T, prev: T) => void,
  ) => {
    let previous = selector(state);
    return subscribe(() => {
      const next = selector(state);
      if (!Object.is(next, previous)) {
        const prev = previous;
        previous = next;
        listener(next, prev);
      }
    });
  };
  return { state, listeners, notify, subscribe, subscribeSelector };
});

vi.mock('../store/FlowChatStore', () => ({
  flowChatStore: {
    getState: () => hoistedSource.state,
    subscribe: hoistedSource.subscribe,
    subscribeSelector: hoistedSource.subscribeSelector,
  },
}));

function buildMarkdownPayload(turnIndex: number, roundIndex: number, itemIndex: number): string {
  // Periodic multi-section (> 3000 chars) Markdown blocks force ConversationDocumentProjection
  // through the real `markdownSections` block-tokenizer & multi-section splitting path.
  if (roundIndex === 0 && itemIndex === 0 && turnIndex % 15 === 0) {
    const paragraphs = Array.from({ length: 14 }, (_, sec) => [
      `### Section ${sec + 1}: Turn ${turnIndex} Architecture Notes`,
      '',
      `Turn ${turnIndex} round ${roundIndex} section ${sec} deterministic narrative verifying multi-section markdown tokenization and cached boundary reuse across 300 turns.`,
      '',
      `- Metric alpha-${sec}: latency_p99=${10 + sec}ms, shard=${turnIndex % 16}`,
      `- Metric beta-${sec}: retained_rows=${(sec + 1) * 4}, status=\`verified\``,
      '',
      '```ts',
      `export function verifyShard_${turnIndex}_${sec}(input: number): number {`,
      `  return (input * ${sec + 3}) ^ ${turnIndex + 1};`,
      '}',
      '```',
      '',
    ].join('\n'));
    return `## Turn ${turnIndex} Consolidated Report\n\n${paragraphs.join('\n')}`;
  }

  return [
    `### Turn ${turnIndex} · Round ${roundIndex} · Block ${itemIndex}`,
    '',
    `Deterministic markdown summary for shard \`${turnIndex % 16}\`:`,
    `- Verified item \`${itemIndex}\` in round **${roundIndex}**`,
    `- Code token: \`const v_${turnIndex}_${itemIndex} = ${turnIndex + itemIndex};\``,
    '',
    '```ts',
    `const check = ${turnIndex} + ${itemIndex};`,
    '```',
  ].join('\n');
}

function buildCompletedTurn(
  sessionId: string,
  turnIndex: number,
  itemsPerRound: number,
  roundsPerTurn = 1,
): DialogTurn {
  const baseTs = 1_760_000_000_000 + turnIndex * 10_000;
  const turnId = `chaos-turn-${turnIndex}`;
  const modelRounds: ModelRound[] = [];

  for (let r = 0; r < roundsPerTurn; r += 1) {
    const items: AnyFlowItem[] = [];
    for (let i = 0; i < itemsPerRound; i += 1) {
      const itemId = `${turnId}-r${r}-item-${i}`;
      if (i % 3 === 1) {
        const toolItem: FlowToolItem = {
          id: itemId,
          type: 'tool',
          timestamp: baseTs + r * 500 + i * 10,
          status: 'completed',
          toolName: i % 2 === 0 ? 'Read' : 'Grep',
          toolCall: {
            id: `call-${itemId}`,
            input: { path: `src/module_${turnIndex % 40}/file_${i}.ts` },
          },
          toolResult: {
            result: `matched ${i} lines`,
            success: true,
            duration_ms: 12,
          },
        };
        items.push(toolItem);
      } else {
        const textItem: FlowTextItem = {
          id: itemId,
          type: 'text',
          timestamp: baseTs + r * 500 + i * 10,
          status: 'completed',
          isStreaming: false,
          isMarkdown: true,
          content: buildMarkdownPayload(turnIndex, r, i),
        };
        items.push(textItem);
      }
    }

    modelRounds.push({
      id: `${turnId}-round-${r}`,
      index: r,
      items,
      isStreaming: false,
      isComplete: true,
      status: 'completed',
      startTime: baseTs + r * 500,
      endTime: baseTs + r * 500 + 400,
      durationMs: 400,
    });
  }

  return {
    id: turnId,
    sessionId,
    userMessage: {
      id: `user-${turnId}`,
      content: `User prompt #${turnIndex}: analyze shard ${turnIndex % 16}`,
      timestamp: baseTs,
    },
    modelRounds,
    status: 'completed',
    startTime: baseTs,
    endTime: baseTs + roundsPerTurn * 500,
    storageTurnIndex: turnIndex,
    success: true,
    hasFinalResponse: true,
  };
}

function buildStreamingTurn(
  sessionId: string,
  turnIndex: number,
  streamedText: string,
  extraToolCount = 0,
): DialogTurn {
  const baseTs = 1_760_010_000_000 + turnIndex * 10_000;
  const turnId = `chaos-live-turn-${turnIndex}`;
  const items: AnyFlowItem[] = [];

  for (let i = 0; i < extraToolCount; i += 1) {
    items.push({
      id: `${turnId}-tool-${i}`,
      type: 'tool',
      timestamp: baseTs + i * 10,
      status: 'completed',
      toolName: 'Read',
      toolCall: { id: `live-call-${i}`, input: { path: `src/live_${i}.ts` } },
      toolResult: { result: 'ok', success: true, duration_ms: 4 },
    });
  }

  items.push({
    id: `${turnId}-stream-text`,
    type: 'text',
    timestamp: baseTs + 500,
    status: 'streaming',
    isStreaming: true,
    isMarkdown: true,
    content: streamedText,
  });

  return {
    id: turnId,
    sessionId,
    userMessage: {
      id: `user-${turnId}`,
      content: `Streaming chaos prompt #${turnIndex}`,
      timestamp: baseTs,
    },
    modelRounds: [
      {
        id: `${turnId}-round-0`,
        index: 0,
        items,
        isStreaming: true,
        isComplete: false,
        status: 'streaming',
        startTime: baseTs + 10,
      },
    ],
    status: 'processing',
    startTime: baseTs,
  };
}

function buildChaosSession(
  sessionId: string,
  dialogTurns: DialogTurn[],
  overrides: Partial<Session> = {},
): Session {
  return {
    sessionId,
    title: `Chaos Session ${sessionId}`,
    dialogTurns,
    status: 'active',
    config: { modelName: 'chaos-model' },
    createdAt: 1_760_000_000_000,
    lastActiveAt: Date.now(),
    historyState: 'ready',
    ...overrides,
  } as Session;
}

describe('Chaos & Scale Performance Moat (Lane 13)', () => {
  afterEach(() => {
    hoistedSource.state.sessions = new Map();
    hoistedSource.state.activeSessionId = null;
    hoistedSource.listeners.clear();
    activateSurface(LOCAL_SURFACE_ID);
    vi.restoreAllMocks();
  });

  it('replays 300 turns with 12,000+ items and sustains incremental streaming chunk updates with stable reference reuse', () => {
    const sessionId = 'chaos-300-turns';
    // 300 turns * 2 rounds * 20 items = 12,000 flow items + 300 user messages.
    const settledTurns: DialogTurn[] = Array.from({ length: 300 }, (_, idx) =>
      buildCompletedTurn(sessionId, idx, 20, 2),
    );
    const totalFlowItems = settledTurns.reduce(
      (sum, turn) =>
        sum + turn.modelRounds.reduce((roundSum, round) => roundSum + round.items.length, 0),
      0,
    );
    expect(totalFlowItems).toBe(12_000);

    const store = createModernFlowChatStore(null);
    const initialLiveTurn = buildStreamingTurn(sessionId, 300, 'init-0');
    const initialSession = buildChaosSession(sessionId, [...settledTurns, initialLiveTurn]);

    const tInitialStart = performance.now();
    store.getState().setActiveSession(initialSession);
    const initialProjectMs = performance.now() - tInitialStart;
    const baselineVirtualItems = store.getState().virtualItems;

    // 300 settled turns + 1 streaming turn must all project cleanly.
    expect(baselineVirtualItems.length).toBeGreaterThanOrEqual(602);
    // Warm-up full projection of 300 turns / 12k items must stay tightly budgeted.
    expect(initialProjectMs).toBeLessThan(1_500);

    // Also run ConversationDocumentProjection on top of ModernFlowChatStore output,
    // exercising real `markdownSections` splitting across all `isMarkdown: true` blocks.
    const docProjection = new ConversationDocumentProjection();
    const reader = new FlowChatReaderState();
    const toolLabels = new Map<string, string>([
      ['Read', 'Read'],
      ['Grep', 'Grep'],
    ]);
    const tDocInitialStart = performance.now();
    const baselineDocRows = docProjection.project(baselineVirtualItems, {
      reader,
      sessionId,
      toolLabels,
    });
    const docInitialMs = performance.now() - tDocInitialStart;
    expect(baselineDocRows.length).toBeGreaterThan(baselineVirtualItems.length);
    // Hard-assert that real `markdownSections` splitting executed on multi-section markdown items.
    const baselineMarkdownSectionRows = baselineDocRows.filter(
      row => row.timeline?.markdownSection !== undefined,
    );
    const splitMarkdownSectionRows = baselineMarkdownSectionRows.filter(
      row => (row.timeline?.markdownSection?.start ?? 0) > 0,
    );
    expect(baselineMarkdownSectionRows.length).toBeGreaterThan(300);
    expect(splitMarkdownSectionRows.length).toBeGreaterThanOrEqual(20);
    expect(docInitialMs).toBeLessThan(2_500);

    // Simulate 120 rapid streaming Markdown chunk updates appended to turn #300 while
    // turns 0..299 remain settled immutable references.
    const settledPrefixLength = baselineVirtualItems.length - 2;
    let accumulated = '## Live Streaming Analysis\n\n- chunk-0: initialized\n';
    let currentSession = initialSession;

    const tStreamStart = performance.now();
    for (let chunk = 1; chunk <= 120; chunk += 1) {
      accumulated += chunk % 10 === 0
        ? `\n### Streaming Checkpoint ${chunk}\n\n\`\`\`ts\nconst checkpoint_${chunk} = ${chunk};\n\`\`\`\n`
        : `- chunk-${chunk}: streaming markdown payload line for incremental prefix reuse\n`;
      const updatedLiveTurn = buildStreamingTurn(sessionId, 300, accumulated, 2);
      currentSession = buildChaosSession(
        sessionId,
        [...settledTurns, updatedLiveTurn],
        { lastActiveAt: 1_760_020_000_000 + chunk },
      );
      store.getState().setActiveSession(currentSession);
    }
    const stream120ChunksMs = performance.now() - tStreamStart;

    const afterStreamVirtualItems = store.getState().virtualItems;
    // Every single settled virtual item across all 300 historical turns must be
    // reused by exact object identity (zero churn / zero memory amplification).
    let reusedSettledCount = 0;
    for (let i = 0; i < settledPrefixLength; i += 1) {
      if (afterStreamVirtualItems[i] === baselineVirtualItems[i]) {
        reusedSettledCount += 1;
      }
    }
    expect(reusedSettledCount).toBe(settledPrefixLength);

    // Document projection must also reuse settled rows (including multi-section markdown rows)
    // when re-projecting after streaming.
    const tDocReprojectStart = performance.now();
    const afterDocRows = docProjection.project(afterStreamVirtualItems, {
      reader,
      sessionId,
      toolLabels,
    });
    const docReprojectMs = performance.now() - tDocReprojectStart;
    expect(
      afterDocRows.some(
        row => row.turnId === 'chaos-live-turn-300' && (row.timeline?.markdownSection?.start ?? 0) > 0,
      ),
    ).toBe(true);

    const firstLiveBaselineIdx = baselineDocRows.findIndex(
      row => row.turnId === 'chaos-live-turn-300',
    );
    expect(firstLiveBaselineIdx).toBeGreaterThan(300);
    const settledDocPrefix = firstLiveBaselineIdx;
    let reusedDocRows = 0;
    for (let i = 0; i < settledDocPrefix; i += 1) {
      if (afterDocRows[i] === baselineDocRows[i]) {
        reusedDocRows += 1;
      }
    }
    expect(reusedDocRows).toBe(settledDocPrefix);
    // 120 incremental streaming updates over a 300-turn markdown transcript must stay tightly budgeted.
    expect(stream120ChunksMs).toBeLessThan(1_500);
    expect(docReprojectMs).toBeLessThan(350);
    // Clear releases session & virtual item references cleanly.
    store.getState().clear();
    expect(store.getState().activeSession).toBeNull();
    expect(store.getState().virtualItems).toHaveLength(0);
  });

  it('bounds retained view memory LRU capacity and isolates projector snapshots across 60 session switches', () => {
    const memory = new RetainedViewMemory<string, { rows: number[] }>(MAX_RETAINED_SESSION_VIEWS);
    for (let i = 0; i < 60; i += 1) {
      memory.put(`view-${i}`, { rows: [i, i + 1, i + 2] });
      expect(memory.size).toBeLessThanOrEqual(MAX_RETAINED_SESSION_VIEWS);
    }
    expect(memory.size).toBe(MAX_RETAINED_SESSION_VIEWS);
    // Only the last MAX_RETAINED_SESSION_VIEWS entries survive; oldest views were evicted.
    expect(memory.peek('view-0')).toBeUndefined();
    expect(memory.peek(`view-${60 - MAX_RETAINED_SESSION_VIEWS - 1}`)).toBeUndefined();
    expect(memory.peek('view-59')).toEqual({ rows: [59, 60, 61] });

    // Verify snapshot projector warm-hit stability when toggling between two 100-turn sessions.
    const projector = createSessionVirtualItemProjector({ reuseSnapshotsAcrossMounts: false });
    const sA = buildChaosSession(
      'switch-A',
      Array.from({ length: 100 }, (_, i) => buildCompletedTurn('switch-A', i, 6, 1)),
    );
    const sB = buildChaosSession(
      'switch-B',
      Array.from({ length: 100 }, (_, i) => buildCompletedTurn('switch-B', i, 6, 1)),
    );

    const firstA = projector(sA);
    const firstB = projector(sB);
    const secondA = projector(sA);
    const secondB = projector(sB);

    // Same immutable dialogTurns reference hits warm cache with exact array identity.
    expect(secondA).toBe(firstA);
    expect(secondB).toBe(firstB);

    // Bounded heap-growth guardrail across 60 session switches + clear():
    // churn 60 fresh 25-turn sessions through a ModernFlowChatStore and verify heapUsed
    // does not exhibit runaway linear retention once cleared.
    const churnStore = createModernFlowChatStore(null);
    const baselineHeapUsed = process.memoryUsage().heapUsed;
    for (let i = 0; i < 60; i += 1) {
      const transientSession = buildChaosSession(
        `churn-session-${i}`,
        Array.from({ length: 25 }, (_, t) => buildCompletedTurn(`churn-session-${i}`, t, 4, 1)),
      );
      churnStore.getState().setActiveSession(transientSession);
      expect(churnStore.getState().virtualItems.length).toBeGreaterThanOrEqual(50);
    }
    churnStore.getState().clear();
    expect(churnStore.getState().activeSession).toBeNull();
    expect(churnStore.getState().virtualItems).toHaveLength(0);
    const afterChurnHeapUsed = process.memoryUsage().heapUsed;
    const heapDeltaBytes = afterChurnHeapUsed - baselineHeapUsed;
    // 60 x 25 turns cleared must stay bounded (< 256 MiB delta even without manual GC).
    expect(heapDeltaBytes).toBeLessThan(256 * 1024 * 1024);

    // Clearing projector drops references cleanly.
    expect(projector(null)).toHaveLength(0);
  });

  it('suppresses projection rebuilds during inactive tab streaming bursts and converges on reactivation', async () => {
    const sessionId = 'chaos-inactive-tab';
    const initialTurns = Array.from({ length: 40 }, (_, i) =>
      buildCompletedTurn(sessionId, i, 4, 1),
    );
    const initialSession = buildChaosSession(sessionId, initialTurns, {
      title: 'Inactive Burst Initial',
    });
    hoistedSource.state.sessions = new Map([[sessionId, initialSession]]);
    hoistedSource.state.activeSessionId = sessionId;

    let renderCount = 0;
    let observedSession: Session | null = null;
    let observedVirtualItems: VirtualItem[] = [];

    function Probe() {
      renderCount += 1;
      observedSession = useActiveSession();
      observedVirtualItems = useVirtualItems();
      return null;
    }

    const scope = {
      surfaceId: LOCAL_SURFACE_ID,
      sessionId,
      viewId: 'chaos-tab',
      presentation: 'standard' as const,
    };
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          React.createElement(
            ConversationViewProvider,
            { scope, isActive: true },
            React.createElement(Probe),
          ),
        );
      });
      const initialVirtualCount = observedVirtualItems.length;
      expect(observedSession?.dialogTurns).toHaveLength(40);
      expect(initialVirtualCount).toBeGreaterThanOrEqual(80);

      // Deactivate tab (user switched to another pane/session).
      await act(async () => {
        root.render(
          React.createElement(
            ConversationViewProvider,
            { scope, isActive: false },
            React.createElement(Probe),
          ),
        );
      });
      const rendersWhileInactiveStart = renderCount;
      const frozenVirtualRef = observedVirtualItems;

      // Fire 200 streaming updates while inactive (growing turn #40 + adding turns #41..#45).
      await act(async () => {
        let turns = [...initialTurns];
        for (let burst = 0; burst < 200; burst += 1) {
          if (burst % 40 === 0 && burst > 0) {
            turns = [...turns, buildCompletedTurn(sessionId, 40 + burst / 40, 4, 1)];
          }
          const streaming = buildStreamingTurn(sessionId, 999, `burst-${burst}`);
          const nextSession = buildChaosSession(sessionId, [...turns, streaming], {
            title: `Burst ${burst}`,
            lastActiveAt: 1_760_050_000_000 + burst,
          });
          hoistedSource.state.sessions = new Map(hoistedSource.state.sessions);
          hoistedSource.state.sessions.set(sessionId, nextSession);
          hoistedSource.notify();
        }
      });

      // Zero redundant renders and zero projection rebuilds while inactive.
      expect(renderCount).toBe(rendersWhileInactiveStart);
      expect(observedVirtualItems).toBe(frozenVirtualRef);
      expect(observedSession?.dialogTurns).toHaveLength(40);

      // Reactivate tab: must immediately converge to the final state (40 + 4 completed + 1 streaming = 45 turns).
      await act(async () => {
        root.render(
          React.createElement(
            ConversationViewProvider,
            { scope, isActive: true },
            React.createElement(Probe),
          ),
        );
      });
      expect(observedSession?.dialogTurns).toHaveLength(45);
      expect(observedSession?.title).toBe('Burst 199');
      expect(observedVirtualItems.length).toBeGreaterThan(initialVirtualCount);
      const lastItem = observedVirtualItems[observedVirtualItems.length - 1];
      expect(lastItem.type).toBe('model-round');
      if (lastItem.type === 'model-round') {
        const lastText = lastItem.data.items.at(-1);
        expect(lastText?.type).toBe('text');
        if (lastText?.type === 'text') {
          expect(lastText.content).toBe('burst-199');
        }
      }
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it('stabilizes virtualizer sub-pixel jitter and bounds overscan window across 10,000 rows', () => {
    // 1. Sub-pixel oscillation circuit breaker under 500 rapid ResizeObserver jitter samples.
    let cachedHeight: number | undefined;
    let record: RowOscillationRecord | undefined;
    let suppressedCount = 0;

    // First measurement preserves exact fractional height.
    const first = stabilizeMeasuredRowHeight(142.375, cachedHeight, record, 1000);
    expect(first.suppressed).toBe(false);
    expect(first.heightPx).toBe(142.375);
    cachedHeight = first.heightPx;
    record = first.record;

    // Ping-pong jitter with total peak-to-peak amplitude strictly below SUBPIXEL_OSCILLATION_EPSILON_PX (0.5px).
    // Once locked on the first sub-pixel sample, half the samples equal the locked height (delta === 0, no-op)
    // and every opposite-side sample must be suppressed so committed height never thrashes.
    const jitterStep = SUBPIXEL_OSCILLATION_EPSILON_PX * 0.4;
    let committedChanges = 0;
    for (let i = 1; i <= 500; i += 1) {
      const prevHeight = cachedHeight;
      const raw = i % 2 === 1 ? 142.375 + jitterStep : 142.375 - jitterStep;
      const step = stabilizeMeasuredRowHeight(raw, cachedHeight, record, 1000 + i);
      cachedHeight = step.heightPx;
      record = step.record;
      if (step.suppressed) suppressedCount += 1;
      if (cachedHeight !== prevHeight) committedChanges += 1;
    }
    // At most 1 initial sub-pixel commit; all 250 opposite-side jitter samples must be suppressed with zero thrashing.
    expect(committedChanges).toBeLessThanOrEqual(1);
    expect(suppressedCount).toBeGreaterThanOrEqual(249);
    expect(Math.abs((cachedHeight ?? 0) - 142.375)).toBeLessThanOrEqual(jitterStep + 1e-6);

    // 2. Macro ping-pong (A <-> B with > 0.5px delta) must trip circuit breaker within MAX_NO_PROGRESS_REMEASURES.
    let macroCached: number | undefined = 200;
    let macroRecord: RowOscillationRecord | undefined = {
      committedPx: 200,
      previousCommittedPx: null,
      lastObservedPx: 200,
      oscillationCount: 0,
      lastEventAtMs: 5000,
    };
    let macroSuppressed = 0;
    let macroChanges = 0;
    for (let i = 1; i <= 40; i += 1) {
      const prevMacro = macroCached;
      const target = i % 2 === 1 ? 212 : 200;
      const res = stabilizeMeasuredRowHeight(target, macroCached, macroRecord, 5000 + i * 10);
      macroCached = res.heightPx;
      macroRecord = res.record;
      if (res.suppressed) macroSuppressed += 1;
      if (macroCached !== prevMacro) macroChanges += 1;
    }
    // Circuit breaker must lock the row within MAX_NO_PROGRESS_REMEASURES (6) samples and suppress every subsequent opposite-side flip.
    expect(macroChanges).toBeLessThanOrEqual(6);
    expect(macroSuppressed).toBeGreaterThanOrEqual(15);

    // 3. Legitimate real growth (+80px) must pass through unsuppressed after stabilization.
    const realGrowth = stabilizeMeasuredRowHeight(300, cachedHeight, record, 3000);
    expect(realGrowth.suppressed).toBe(false);
    expect(realGrowth.heightPx).toBe(300);

    // 4. Overscan + visible range + padding geometry over 10,000 virtual rows.
    const totalRows = 10_000;
    const rowHeight = 64;
    const viewportPx = 900;
    const overscan = timelineOverscanRange(
      5_000,
      5_014,
      totalRows,
      viewportPx,
      () => rowHeight,
      8,
    );
    // Max 8 speculative items above and below visible range [5000..5014].
    expect(overscan.length).toBeLessThanOrEqual(15 + 16);
    expect(overscan[0]).toBeGreaterThanOrEqual(4_992);
    expect(overscan[overscan.length - 1]).toBeLessThanOrEqual(5_022);

    const renderedWindow: FlowChatVirtualRow[] = overscan.map(index => ({
      index,
      key: `row-${index}`,
      startPx: index * rowHeight,
      endPx: (index + 1) * rowHeight,
    }));
    const visible = visibleRowRange(renderedWindow, 5_000 * rowHeight, viewportPx);
    expect(visible).not.toBeNull();
    expect(visible!.startIndex).toBe(5_000);
    expect(visible!.endIndex).toBe(5_014);

    const padding = virtualWindowPaddingPx(renderedWindow, totalRows * rowHeight, 0);
    expect(padding.paddingTopPx).toBe(renderedWindow[0].startPx);
    expect(padding.paddingBottomPx).toBe(
      totalRows * rowHeight - renderedWindow[renderedWindow.length - 1].endPx,
    );
  });

  it('coalesces 10,000 rapid streaming text chunks through EventBatcher without dropping a single character', () => {
    interface TextChunkBatchPayload {
      sessionId: string;
      text: string;
    }
    const flushedBatches: Array<Array<{ key: string; payload: TextChunkBatchPayload }>> = [];
    const batcher = new EventBatcher({
      onFlush: events => {
        flushedBatches.push(events as Array<{ key: string; payload: TextChunkBatchPayload }>);
      },
    });

    try {
      const key = generateTextChunkKey({
        sessionId: 'chaos-batch-s1',
        turnId: 'turn-1',
        roundId: 'round-1',
        text: '',
        contentType: 'text',
      });
      const expectedParts: string[] = [];

      const tStart = performance.now();
      for (let i = 0; i < 10_000; i += 1) {
        const piece = `t${i},`;
        expectedParts.push(piece);
        batcher.add(
          key,
          { sessionId: 'chaos-batch-s1', text: piece },
          'accumulate',
          (existing, incoming) => ({
            ...existing,
            text: existing.text + incoming.text,
          }),
          { maxLatencyMs: 32, flushAfterCount: 500 },
        );
      }
      batcher.flushNow();
      const elapsed = performance.now() - tStart;

      // Batcher must have drastically coalesced 10,000 events into far fewer flushes.
      expect(flushedBatches.length).toBeGreaterThanOrEqual(1);
      expect(flushedBatches.length).toBeLessThan(100);

      const reconstructed = flushedBatches
        .flatMap(batch => batch.map(ev => ev.payload.text))
        .join('');
      expect(reconstructed).toBe(expectedParts.join(''));
      expect(elapsed).toBeLessThan(500);
    } finally {
      batcher.destroy();
    }
  });

  it('guards 20MB+ giant diff & large-paste payloads within deterministic latency and bounded output', () => {
    // Build >20 MiB original + modified source payloads (~210,000 lines x ~105 bytes each).
    const lineCount = 210_000;
    const commonLine = 'export const payloadSegment = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789";';
    const origLines = new Array<string>(lineCount);
    const modLines = new Array<string>(lineCount);
    for (let i = 0; i < lineCount; i += 1) {
      const line = `${commonLine} // L${i}`;
      origLines[i] = line;
      modLines[i] = i === 100_000 ? `${commonLine} // L${i} MUTATED` : line;
    }
    const original20MB = origLines.join('\n');
    const modified20MB = modLines.join('\n');
    expect(original20MB.length).toBeGreaterThan(20 * 1024 * 1024);
    expect(modified20MB.length).toBeGreaterThan(20 * 1024 * 1024);

    // 1. Pre-truncation safety gate must detect 20MB payload in O(1) without scanning all chars.
    const tGateStart = performance.now();
    const needsPreTruncate = shouldPreTruncateForDiff(original20MB, modified20MB);
    const gateMs = performance.now() - tGateStart;
    expect(needsPreTruncate).toBe(true);
    expect(gateMs).toBeLessThan(50);

    // 2. Bounded preview slicing + line diff over truncated 20MB payload must finish fast and stay bounded.
    const tTruncDiffStart = performance.now();
    const preview = truncateForDiff(original20MB, modified20MB);
    expect(preview.truncated).toBe(true);
    expect(preview.originalContent.length).toBeLessThanOrEqual(30_000);
    expect(preview.modifiedContent.length).toBeLessThanOrEqual(30_000);

    const previewDiff = computeLineDiff(preview.originalContent, preview.modifiedContent);
    const capped = truncateDiffLines(previewDiff, 500);
    const truncDiffMs = performance.now() - tTruncDiffStart;
    expect(capped.lines.length).toBeLessThanOrEqual(501);
    expect(truncDiffMs).toBeLessThan(1_000);
    // 3. Single-line minified 20MB blob must also be pre-truncated safely retaining both head and tail.
    const minified20MB = `HEAD_MARKER_${'x'.repeat(20 * 1024 * 1024)}_TAIL_MARKER`;
    expect(shouldPreTruncateForDiff(minified20MB, `${minified20MB}!`)).toBe(true);
    const minifiedPreview = truncateForDiff(minified20MB, `${minified20MB}!`);
    expect(minifiedPreview.truncated).toBe(true);
    expect(minifiedPreview.omittedLines).toBeNull();
    expect(minifiedPreview.originalContent.startsWith('HEAD_MARKER_')).toBe(true);
    expect(minifiedPreview.originalContent.endsWith('_TAIL_MARKER')).toBe(true);

    // 4. Full-file O(N) prefix/suffix fast-path on a realistic 20,000-line source edit (~2MB)
    //    must isolate the single middle hunk without running Myers across all 20,000 lines.
    const midLinesOrig = origLines.slice(0, 20_000).join('\n');
    const midLinesModArr = origLines.slice(0, 20_000);
    midLinesModArr[10_000] = `${commonLine} // MIDDLE_EDIT`;
    const midLinesMod = midLinesModArr.join('\n');
    const tFastPathStart = performance.now();
    const fullDiff = computeLineDiff(midLinesOrig, midLinesMod);
    const fastPathMs = performance.now() - tFastPathStart;
    const added = fullDiff.filter(l => l.type === 'added');
    const removed = fullDiff.filter(l => l.type === 'removed');
    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(added[0].content).toContain('MIDDLE_EDIT');
    expect(fastPathMs).toBeLessThan(600);
    // 5. Large-paste metadata split & expand with multi-MB paste bodies must never rescan bodies.
    const bigBodyA = 'A'.repeat(2 * 1024 * 1024);
    const bigBodyB = '[Pasted Content 2097152 chars] ' + 'B'.repeat(2 * 1024 * 1024);
    const pastes = {
      '[Pasted Content 2097152 chars]': bigBodyA,
      '[Pasted Content 2097152 chars] #2': bigBodyB,
    };
    const promptText = 'Prefix [Pasted Content 2097152 chars] mid [Pasted Content 2097152 chars] #2 [Pasted Content 999 chars] end';
    const tPasteStart = performance.now();
    const parts = splitLargePasteText(promptText, pastes);
    const orphans = findOrphanedLargePastePlaceholders(promptText, pastes);
    const expanded = expandLargePastes(promptText, pastes);
    const pasteMs = performance.now() - tPasteStart;

    expect(parts.filter(p => p.kind === 'paste')).toHaveLength(2);
    expect(orphans).toEqual(['[Pasted Content 999 chars]']);
    expect(expanded.length).toBeGreaterThan(4 * 1024 * 1024);
    expect(pasteMs).toBeLessThan(350);
  });
});
