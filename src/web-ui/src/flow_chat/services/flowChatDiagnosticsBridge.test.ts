import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  recordFlowChatDiagnostic,
  startFlowChatDiagnosticSpan,
} from './flowChatDiagnosticsBridge';

describe('flowChatDiagnosticsBridge', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__flintDiagnostics;
    vi.restoreAllMocks();
  });

  it('forwards structured events to globalThis.__flintDiagnostics.record without throwing when absent', () => {
    // Absent global handle is a safe no-op.
    expect(() => recordFlowChatDiagnostic('session_activate_start', { sessionId: 's1' })).not.toThrow();

    const record = vi.fn();
    (globalThis as Record<string, unknown>).__flintDiagnostics = { record };

    recordFlowChatDiagnostic('virtual_list_measure_storm', { deltaCountInWindow: 61 }, { forceWarn: false });

    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(
      'flow_chat',
      'virtual_list_measure_storm',
      expect.objectContaining({ deltaCountInWindow: 61 }),
    );
  });

  it('warns on console when duration exceeds 150ms or memory delta exceeds 50MB', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const record = vi.fn();
    (globalThis as Record<string, unknown>).__flintDiagnostics = { record };

    recordFlowChatDiagnostic('session_history_hydrated', { turnCount: 1 }, { durationMs: 40 });
    expect(warnSpy).not.toHaveBeenCalled();

    recordFlowChatDiagnostic('session_history_hydrated', { turnCount: 5 }, { durationMs: 240 });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    recordFlowChatDiagnostic('timeline_projection_built', { rowCount: 300 }, { memoryDeltaMb: 64 });
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('records start and finish events through startFlowChatDiagnosticSpan', () => {
    const record = vi.fn();
    (globalThis as Record<string, unknown>).__flintDiagnostics = { record };

    const span = startFlowChatDiagnosticSpan('assistant_open_latest', { workspaceId: 'ws-1' });
    span.finish('end', { sessionId: 'sess-1' });

    expect(record).toHaveBeenCalledTimes(2);
    expect(record.mock.calls[0]?.[1]).toBe('assistant_open_latest_start');
    expect(record.mock.calls[1]?.[1]).toBe('assistant_open_latest_end');
    expect(record.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        workspaceId: 'ws-1',
        sessionId: 'sess-1',
        durationMs: expect.any(Number),
      }),
    );
  });
});
