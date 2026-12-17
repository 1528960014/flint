/**
 * Focused tests for the decomposed streaming modules (Milestone 3A).
 *
 * Contract under test: the extracted modules stay pure (no store import),
 * and the write-arbitration rules they own behave as the store's callers
 * expect — live-stream ownership, superseded attempts, and windowed-read
 * content-loss guards.
 */

import { describe, expect, it } from 'vitest';
import {
  asRuntimeReplayTurn,
  compareDialogTurnOrder,
  isBackendSessionActivelyProcessing,
  isSettledTurnStatus,
  normalizeLiveItemStatus,
  normalizeLiveRoundStatus,
  normalizeLiveTurnStatus,
  persistedReadMayReplaceTurn,
  preserveLiveTurnMetrics,
  settledReadCoversProjectedTurn,
  snapshotDropsProjectedTurnContent,
} from './streamReconciliation';
import {
  deriveRoundAttemptsFromItems,
  itemMatchesIdentity,
  sortAttemptEntries,
  synchronizeRoundAttempts,
  withAttemptMetadata,
} from './roundAttempts';
import {
  areStringArraysEqual,
  mergeLoadedTurnRanges,
  mergeOrdinalIntervals,
  ordinalIsInIntervals,
  selectTargetHistoryPresentationRange,
  sliceLoadedTurnRange,
  startsWithStringArray,
  subtractOrdinalIntervals,
} from './historyWindows';
import {
  appendModelRoundItem,
  applyBatchModelRoundItemUpdates,
  applyModelRoundItemUpdate,
  findToolItemInTurn,
} from './modelRoundItems';
import {
  convertPersistedTurnsToDialogTurns,
  MAX_PERSISTED_TOOL_STRING_CHARS,
  sanitizePersistedToolPayload,
  healDuplicateToolEntriesAcrossRounds,
} from './dialogTurnConversion';
import type { DialogTurn, FlowTextItem, FlowToolItem, ModelRound } from '../../types/flow-chat';

const textItem = (id: string, content: string, isStreaming = false): FlowTextItem => ({
  id,
  type: 'text',
  content,
  isStreaming,
  isMarkdown: true,
  timestamp: 1000,
  status: isStreaming ? 'streaming' : 'completed',
});

const toolItem = (id: string, status: FlowToolItem['status'], withResult = false): FlowToolItem => ({
  id,
  type: 'tool',
  toolName: 'read_file',
  toolCall: { id, input: {} },
  timestamp: 1000,
  status,
  toolResult: withResult ? { result: 'ok', success: true } : undefined,
});

const turn = (overrides: Partial<DialogTurn>): DialogTurn => ({
  id: 'turn-1',
  sessionId: 'session-1',
  status: 'completed',
  modelRounds: [],
  startTime: 1000,
  ...overrides,
});

const round = (overrides: Partial<ModelRound>): ModelRound => ({
  id: 'round-1',
  index: 1,
  items: [],
  isStreaming: false,
  isComplete: true,
  status: 'completed',
  startTime: 1000,
  ...overrides,
});

describe('live status normalization', () => {
  it('maps backend processing states', () => {
    expect(isBackendSessionActivelyProcessing('processing')).toBe(true);
    expect(isBackendSessionActivelyProcessing('Processing {"turnId":"t"}')).toBe(true);
    expect(isBackendSessionActivelyProcessing('waitingfortoolresponse')).toBe(true);
    expect(isBackendSessionActivelyProcessing('paused')).toBe(true);
    expect(isBackendSessionActivelyProcessing('idle')).toBe(false);
    expect(isBackendSessionActivelyProcessing(42)).toBe(false);
  });

  it('normalizes live turn / round / item statuses with fallbacks', () => {
    expect(normalizeLiveTurnStatus('COMPLETED')).toBe('completed');
    expect(normalizeLiveTurnStatus('unknown_state')).toBe('processing');
    expect(normalizeLiveRoundStatus('running', 'processing')).toBe('streaming');
    expect(normalizeLiveRoundStatus('weird', 'completed')).toBe('completed');
    expect(normalizeLiveItemStatus('starting', 'pending')).toBe('preparing');
    expect(normalizeLiveItemStatus('nonsense', 'running')).toBe('running');
  });

  it('classifies settled statuses and orders turns by storage index', () => {
    expect(isSettledTurnStatus('completed')).toBe(true);
    expect(isSettledTurnStatus('processing')).toBe(false);
    const earlier = turn({ id: 'a', storageTurnIndex: 1, startTime: 5000 });
    const later = turn({ id: 'b', storageTurnIndex: 2, startTime: 1000 });
    expect(compareDialogTurnOrder(earlier, later)).toBe(-1);
    expect(compareDialogTurnOrder(later, earlier)).toBe(1);
  });
});

describe('stream write arbitration', () => {
  it('keeps the runtime-owned live turn over a lagging persisted copy', () => {
    const live = turn({
      status: 'processing',
      modelRounds: [round({ items: [textItem('text-1', 'partial stream', true)] })],
    });
    const lagging = turn({ status: 'completed', modelRounds: [round({ items: [textItem('text-1', 'partial')] })] });
    expect(persistedReadMayReplaceTurn('session-1', live, lagging, 'turn-1', true, true)).toBe(false);
  });

  it('adopts a settled host record that covers the projection', () => {
    const live = turn({
      status: 'processing',
      modelRounds: [round({ items: [textItem('text-1', 'full response')] })],
    });
    const settled = turn({
      status: 'completed',
      modelRounds: [round({ items: [textItem('text-1', 'full response'), toolItem('tool-1', 'completed', true)] })],
    });
    expect(persistedReadMayReplaceTurn('session-1', live, settled, undefined, true, true)).toBe(true);
  });

  it('refuses a windowed read that drops projected content', () => {
    const current = turn({
      status: 'completed',
      modelRounds: [round({ items: [textItem('text-1', 'painted content')] })],
    });
    const hollow = turn({ status: 'completed', modelRounds: [] });
    expect(snapshotDropsProjectedTurnContent(current, hollow)).toBe(true);
    expect(settledReadCoversProjectedTurn(current, hollow)).toBe(false);
  });

  it('keeps live metrics an older host checkpoint lacks', () => {
    const current = turn({
      status: 'completed',
      tokenUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, timestamp: 2, turnId: 'turn-1', source: 'model_request' },
      modelRounds: [round({ ttftMs: 120 })],
    });
    const persisted = turn({ status: 'completed', modelRounds: [round({ ttftMs: undefined })] });
    const merged = preserveLiveTurnMetrics(current, persisted);
    expect(merged.modelRounds[0]?.ttftMs).toBe(120);
    expect(merged.tokenUsage?.totalTokens).toBe(15);
  });

  it('strips a runtime replay turn to an empty shell', () => {
    const shell = asRuntimeReplayTurn(turn({ status: 'completed', modelRounds: [round({})] }));
    expect(shell.modelRounds).toHaveLength(0);
    expect(shell.status).toBe('pending');
    expect(shell.endTime).toBeUndefined();
  });
});

describe('round attempt derivation', () => {
  it('groups streamed items by attempt and flags stale ones superseded', () => {
    const derived = deriveRoundAttemptsFromItems([
      withAttemptMetadata(textItem('a', 'first try'), { id: 'attempt:1', index: 1 }),
      withAttemptMetadata(textItem('b', 'second try'), { id: 'attempt:2', index: 2 }),
    ]);
    expect(derived?.map(attempt => attempt.index)).toEqual([1, 2]);
    const synced = synchronizeRoundAttempts(round({
      status: 'streaming',
      isStreaming: true,
      isComplete: false,
      attempts: derived,
    }));
    expect(synced.attempts?.[0]?.status).toBe('superseded');
    expect(synced.attempts?.[1]?.status).toBe('streaming');
    expect(sortAttemptEntries([...(derived ?? [])].reverse())[0]?.index).toBe(1);
  });

  it('matches items by id or toolCall id', () => {
    expect(itemMatchesIdentity(textItem('x', 'hi'), 'x')).toBe(true);
    const tool: FlowToolItem = { ...toolItem('outer', 'pending'), toolCall: { id: 'call-1', input: {} } };
    expect(itemMatchesIdentity(tool, 'call-1')).toBe(true);
    expect(itemMatchesIdentity(tool, 'outer')).toBe(true);
    expect(itemMatchesIdentity(textItem('x', 'hi'), 'y')).toBe(false);
  });
});

describe('history window math', () => {
  it('merges adjacent loaded ranges and keeps contiguous turns', () => {
    const base = { lastAccessedAt: 1, source: 'initial-tail' as const };
    const first = { ...base, startOrdinal: 0, endOrdinalExclusive: 2, turns: [turn({ id: 't0' }), turn({ id: 't1' })] };
    const second = { ...base, startOrdinal: 2, endOrdinalExclusive: 4, turns: [turn({ id: 't2' }), turn({ id: 't3' })] };
    const merged = mergeLoadedTurnRanges([first], second);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.turns.map(t => t.id)).toEqual(['t0', 't1', 't2', 't3']);
  });

  it('slices within a range and refuses out-of-bounds slices', () => {
    const range = {
      startOrdinal: 0,
      endOrdinalExclusive: 3,
      turns: [turn({ id: 'a' }), turn({ id: 'b' }), turn({ id: 'c' })],
      lastAccessedAt: 1,
      source: 'initial-tail' as const,
    };
    expect(sliceLoadedTurnRange(range, 1, 3)?.map(t => t.id)).toEqual(['b', 'c']);
    expect(sliceLoadedTurnRange(range, 2, 5)).toBeNull();
  });

  it('merges, probes, and subtracts ordinal intervals', () => {
    const intervals = mergeOrdinalIntervals([
      { startOrdinal: 4, endOrdinalExclusive: 6 },
      { startOrdinal: 0, endOrdinalExclusive: 3 },
      { startOrdinal: 5, endOrdinalExclusive: 8 },
    ]);
    expect(intervals).toEqual([
      { startOrdinal: 0, endOrdinalExclusive: 3 },
      { startOrdinal: 4, endOrdinalExclusive: 8 },
    ]);
    expect(ordinalIsInIntervals(5, intervals)).toBe(true);
    expect(ordinalIsInIntervals(3, intervals)).toBe(false);
    expect(subtractOrdinalIntervals({ startOrdinal: 0, endOrdinalExclusive: 8 }, intervals)).toEqual([
      { startOrdinal: 3, endOrdinalExclusive: 4 },
    ]);
  });

  it('selects presentation windows within the soft budget', () => {
    const range = {
      startOrdinal: 0,
      endOrdinalExclusive: 200,
      turns: [],
      lastAccessedAt: 1,
      source: 'initial-tail' as const,
    };
    const selected = selectTargetHistoryPresentationRange(range, 100);
    expect(selected.endOrdinalExclusive - selected.startOrdinal).toBeLessThanOrEqual(48);
    expect(selected.endOrdinalExclusive).toBeGreaterThan(100);
  });

  it('compares string arrays exactly and by prefix', () => {
    expect(areStringArraysEqual(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(areStringArraysEqual(['a'], ['a', 'b'])).toBe(false);
    expect(startsWithStringArray(['a', 'b', 'c'], ['a', 'b'])).toBe(true);
    expect(startsWithStringArray(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('modelRoundItems', () => {
  it('appends, patches, batch-updates, and locates tool items cleanly', () => {
    const baseTurn = turn({
      modelRounds: [round({ id: 'r1', items: [textItem('t1', 'hello', true)] })],
    });
    const appended = appendModelRoundItem(baseTurn, toolItem('tool-1', 'running'), 'r1');
    expect(appended.missingRoundReason).toBeUndefined();
    expect(findToolItemInTurn(appended.turn, 'tool-1')?.id).toBe('tool-1');

    const patched = applyModelRoundItemUpdate(appended.turn, 'tool-1', {
      status: 'completed',
    });
    expect(patched.updated).toBe(true);
    expect(findToolItemInTurn(patched.turn, 'tool-1')?.status).toBe('completed');

    const batched = applyBatchModelRoundItemUpdates(patched.turn, [
      { itemId: 't1', changes: { content: 'hello world', isStreaming: false, status: 'completed' } },
    ]);
    expect((batched.modelRounds[0].items[0] as FlowTextItem).content).toBe('hello world');
  });

  it('reports missing round reasons without mutating the turn', () => {
    const emptyTurn = turn({ modelRounds: [] });
    expect(appendModelRoundItem(emptyTurn, textItem('t1', 'x')).missingRoundReason).toBe('no_rounds');
    const oneRound = turn({ modelRounds: [round({ id: 'r1' })] });
    expect(appendModelRoundItem(oneRound, textItem('t1', 'x'), 'missing').missingRoundReason).toBe('round_not_found');
  });
});

describe('dialogTurnConversion', () => {
  it('heals duplicate tool entries across rounds by merging terminal outcome into the first round', () => {
    const r1 = round({ id: 'r1', index: 0, items: [toolItem('tool-1', 'running', false)] });
    const r2 = round({ id: 'r2', index: 1, items: [toolItem('tool-1', 'completed', true)] });
    healDuplicateToolEntriesAcrossRounds([r1, r2]);
    expect(r1.items).toHaveLength(1);
    expect((r1.items[0] as FlowToolItem).status).toBe('completed');
    expect((r1.items[0] as FlowToolItem).toolResult?.success).toBe(true);
    expect(r2.items).toHaveLength(0);
  });

  it('converts persisted turns and notifies onPersistedTurn for settled turns only', () => {
    const persisted: DialogTurn[] = [];
    const converted = convertPersistedTurnsToDialogTurns(
      [
        {
          turnId: 'turn-settled',
          sessionId: 's1',
          turnIndex: 0,
          timestamp: 1000,
          status: 'completed',
          userMessage: { id: 'u1', content: 'hi', timestamp: 1000 },
          modelRounds: [
            {
              id: 'r1',
              roundIndex: 0,
              status: 'completed',
              timestamp: 1001,
              textItems: [{ id: 'txt1', content: 'pong', timestamp: 1002, status: 'completed' }],
              toolItems: [],
            },
          ],
        },
      ],
      { onPersistedTurn: (t) => persisted.push(t) },
    );
    expect(converted).toHaveLength(1);
    expect(persisted).toHaveLength(1);
    expect(converted[0].modelRounds[0].items).toHaveLength(1);
  });

  it('truncates oversized persisted tool outputs and base64 payloads without touching live turns', () => {
    const hugeStdout = `HEAD_MARKER\n${'line output text 0123456789\n'.repeat(6_000)}TAIL_MARKER`;
    const hugeDataUri = `data:image/png;base64,${'B'.repeat(90_000)}`;
    const base64Alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const hugeRawBase64 = base64Alphabet.repeat(Math.ceil((MAX_PERSISTED_TOOL_STRING_CHARS + 50_000) / base64Alphabet.length));
    const sanitized = sanitizePersistedToolPayload({
      stdout: hugeStdout,
      rawBase64: hugeRawBase64,
      nested: [{ preview: hugeDataUri, ok: true }],
    });
    expect(sanitized.stdout.length).toBeLessThan(MAX_PERSISTED_TOOL_STRING_CHARS);
    expect(sanitized.stdout).toContain('HEAD_MARKER');
    expect(sanitized.stdout).toContain('TAIL_MARKER');
    expect(sanitized.stdout).toContain('omitted from UI memory for performance');
    expect(sanitized.rawBase64).toContain('Binary/Base64 payload omitted');
    expect(sanitized.nested[0].preview).toContain('Binary/Base64 payload omitted');
    expect(sanitized.nested[0].ok).toBe(true);

    const makeTurn = (turnId: string, status: 'completed' | 'in_progress') => ({
      turnId,
      sessionId: 's-huge',
      turnIndex: 0,
      timestamp: 1000,
      status,
      userMessage: { id: `u-${turnId}`, content: 'run', timestamp: 1000 },
      modelRounds: [
        {
          id: `r-${turnId}`,
          roundIndex: 0,
          status,
          timestamp: 1001,
          textItems: [],
          toolItems: [
            {
              id: `t-${turnId}`,
              toolName: 'view_image',
              status,
              startTime: 1001,
              toolCall: { id: `t-${turnId}`, name: 'view_image', input: { raw: hugeDataUri } },
              toolResult: { success: true, result: { output: hugeStdout } },
            },
          ],
        },
      ],
    });

    const converted = convertPersistedTurnsToDialogTurns(
      [makeTurn('turn-settled', 'completed'), makeTurn('turn-live', 'in_progress')],
      { activeTurnId: 'turn-live' },
    );
    const settledTool = converted[0].modelRounds[0].items[0] as FlowToolItem;
    expect(String((settledTool.toolCall.input as Record<string, unknown>).raw)).toContain('Binary/Base64 payload omitted');
    expect(String((settledTool.toolResult?.result as Record<string, unknown>).output)).toContain('HEAD_MARKER');
    expect(String((settledTool.toolResult?.result as Record<string, unknown>).output)).toContain('TAIL_MARKER');
    expect(String((settledTool.toolResult?.result as Record<string, unknown>).output)).toContain('omitted from UI memory for performance');

    const liveTool = converted[1].modelRounds[0].items[0] as FlowToolItem;
    expect((liveTool.toolCall.input as Record<string, unknown>).raw).toBe(hugeDataUri);
    expect((liveTool.toolResult?.result as Record<string, unknown>).output).toBe(hugeStdout);
  });
});
