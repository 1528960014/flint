import { describe, expect, it } from 'vitest';
import { SessionActivityStore } from '@/flow_chat/store/sessionActivityStore';
import { catalogSessionStatus, catalogWorkspaceRunning } from './catalogSessionStatus';

const summary = (extra: Record<string, unknown>) => ({
  sessionId: 's', execution: 'idle', pendingApprovals: 0, pendingQuestions: 0, ...extra,
});

describe('catalogSessionStatus', () => {
  it('prioritizes interactions that block the host', () => {
    expect(catalogSessionStatus(summary({ execution: 'running', pendingApprovals: 2 }))).toEqual({ kind: 'approval', pendingCount: 2 });
    expect(catalogSessionStatus(summary({ execution: 'running', pendingQuestions: 1 })).kind).toBe('input');
  });

  it('maps execution and unread results', () => {
    expect(catalogSessionStatus(summary({ execution: 'running' })).kind).toBe('running');
    expect(catalogSessionStatus(summary({ execution: 'queued' })).kind).toBe('queued');
    expect(catalogSessionStatus(summary({ unreadCompletion: 'completed' })).kind).toBe('unread');
    expect(catalogSessionStatus(summary({ unreadCompletion: 'interrupted' })).kind).toBe('stopped');
    expect(catalogSessionStatus(summary({ unreadCompletion: 'error' })).kind).toBe('error');
  });

  it.each([
    ['completed', 'unread'], ['failed', 'error'], ['cancelled', 'stopped'],
  ] as const)('projects an unopened delegated session through %s without leaking into another device', (event, kind) => {
    const store = new SessionActivityStore();
    const sessionId = 'flint-delegation-example';
    const payload = { sessionId, turnId: 'delegated-turn' };
    const activity = () => store.get(sessionId, 'local')!.summary!;
    store.observe('local', 'agentic://dialog-turn-started', payload);
    expect(catalogSessionStatus(activity()).kind).toBe('running');
    expect(catalogWorkspaceRunning({ [sessionId]: activity() })).toBe(true);
    expect(catalogWorkspaceRunning(undefined)).toBe(false);
    expect(catalogSessionStatus(store.get(sessionId, 'peer')?.summary).kind).toBe('idle');

    store.observe('local', `agentic://dialog-turn-${event}`, payload);
    expect(catalogWorkspaceRunning({ [sessionId]: activity() })).toBe(false);
    expect(catalogSessionStatus(activity()).kind).toBe(kind);
    if (event === 'completed') {
      store.acknowledge(sessionId, payload.turnId);
      expect(catalogSessionStatus(activity()).kind).toBe('idle');
    }
  });

  it('is idle without a summary', () => {
    expect(catalogSessionStatus(undefined).kind).toBe('idle');
    expect(catalogSessionStatus(summary({})).kind).toBe('idle');
  });
});
