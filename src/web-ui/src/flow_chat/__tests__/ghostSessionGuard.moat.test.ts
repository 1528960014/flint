// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getWorkspaceSessionHierarchy } from '@/app/components/NavPanel/sections/sessions/sessionNavHierarchy';
import { publishedSessionPage } from '@/app/components/NavPanel/sessionCatalogVisibility';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import type { SessionMetadata } from '@/shared/types/session-history';
import {
  maybeRefineSessionTitleOnTurnComplete,
  resetSessionTitleAutoGeneratorState,
  triggerAcpFirstTurnTitleGeneration,
} from '../services/sessionTitleAutoGenerator';
import { flowChatStore } from '../store/FlowChatStore';
import type { DialogTurn, Session } from '../types/flow-chat';

const workspaceId = 'moat-workspace';
const legacyChildId = 'sub_review_worker_ab12cd34';
const prompt = 'Explain why the settings panel loses focus';
const reply = 'The settings panel remounts its input whenever the active workspace changes.';
const usefulTitle = 'Settings panel focus';

function metadata(sessionId: string, sessionName: string, turnCount: number, extra: Partial<SessionMetadata> = {}): SessionMetadata {
  return {
    workspaceId, sessionId, sessionName, turnCount, messageCount: turnCount * 2, toolCallCount: 0,
    agentType: 'Standard', modelName: 'test-model', createdAt: 1, lastActiveAt: 2,
    status: 'active', tags: [], ...extra,
  };
}

function session(sessionId: string, title: string, extra: Partial<Session> = {}): Session {
  return {
    workspaceId, sessionId, title, createdAt: 1, lastActiveAt: 2, config: {}, status: 'idle',
    error: null, historyState: 'new', sessionKind: 'normal', dialogTurns: [], ...extra,
  };
}

function completedTurn(sessionId: string, content: string, input: Partial<DialogTurn['userMessage']> = {}): DialogTurn {
  return {
    id: 'first', sessionId, kind: 'user_dialog', status: 'completed', startTime: 1,
    userMessage: { id: 'user', timestamp: 1, content, ...input },
    modelRounds: [{
      id: 'round', index: 0, startTime: 1, status: 'completed', isComplete: true, isStreaming: false,
      items: [{ id: 'answer', type: 'text', timestamp: 2, status: 'completed', isStreaming: false, content: reply }],
    }],
  };
}

describe('ghost session guard: navigation', () => {
  it('removes only unpublished shells and internal children from an older host page, including activity and counts', () => {
    const sessions = [
      metadata(legacyChildId, '[Image]', 1),
      metadata('real-photo', '[Image]', 1),
      metadata('opaque-child', 'Inspect workspace', 2, { relationship: { kind: 'subagent', parentSessionId: 'real-photo' } }),
      metadata('empty-title', '', 0),
      metadata('whitespace-title', '  ', 0),
      metadata('real-untitled', '', 1),
      metadata('untouched', 'New Session', 0),
      metadata('sub_notes_not_a_nonce', 'New Session', 1),
      metadata('user-renamed', 'New Session', 0, { customMetadata: { titleUserEdited: true } }),
    ];
    const page = publishedSessionPage({
      sessions, hasMore: true, nextCursor: 'older', loadedTopLevelCount: sessions.length - 1,
      totalTopLevelCount: sessions.length, // one linked child on this page, one more root on the next
      activities: sessions.map(({ sessionId }) => ({ sessionId, execution: 'idle', pendingApprovals: 0, pendingQuestions: 0 })),
    });
    const visible = ['real-photo', 'real-untitled', 'sub_notes_not_a_nonce', 'user-renamed'];
    expect(page.sessions.map(s => s.sessionId)).toEqual(visible);
    expect(page.activities?.map(s => s.sessionId)).toEqual(visible);
    expect(page).toMatchObject({ loadedTopLevelCount: 4, totalTopLevelCount: 5, hasMore: true, nextCursor: 'older' });
  });

  it('retains the open blank composer, not orphan workers or other blank shells; the first real turn publishes its row', () => {
    const shell = session('shell', 'New Session');
    const photo = session('photo', '[Image]', { dialogTurns: [completedTurn('photo', '', {
      images: [{ id: 'capture', name: 'capture.png', mimeType: 'image/png' }],
    })] });
    const rows = [shell, session('open', 'New Session'), session('blank', ''), photo,
      session(legacyChildId, '[Image]', { dialogTurns: [completedTurn(legacyChildId, prompt)] })];
    const visible = () => getWorkspaceSessionHierarchy(rows, [workspaceId], s => s.sessionId === 'open')
      .topLevelSessions.map(s => s.sessionId);

    expect(visible()).toEqual(['open', 'photo']);
    rows[0] = { ...shell, dialogTurns: [completedTurn(shell.sessionId, prompt)] };
    expect(visible()).toEqual(['shell', 'open', 'photo']);
  });
});

describe('ghost session guard: automatic titles', () => {
  const originalState = flowChatStore.getState();
  function load(...sessions: Session[]) {
    flowChatStore.setState(s => ({ ...s, sessions: new Map(sessions.map(row => [row.sessionId, row])) }));
  }

  afterEach(() => {
    flowChatStore.setState(() => originalState);
    resetSessionTitleAutoGeneratorState();
    vi.restoreAllMocks();
  });

  it('does not turn assistant-only output or a stale image flag into a title request; a verified image can use the reply', async () => {
    const generate = vi.spyOn(agentAPI, 'generateSessionTitle').mockResolvedValue(usefulTitle);
    const empty = session('empty', '', { dialogTurns: [completedTurn('empty', '', { hasImages: true })] });
    const photo = session('photo', '[Image]', { dialogTurns: [completedTurn('photo', '', {
      hasImages: true, images: [{ id: 'capture', name: 'capture.png', mimeType: 'image/png' }],
    })] });
    load(empty, photo);
    triggerAcpFirstTurnTitleGeneration(empty.sessionId, '', true);
    triggerAcpFirstTurnTitleGeneration(photo.sessionId, '[Image]', true);
    maybeRefineSessionTitleOnTurnComplete(empty.sessionId);
    expect(generate).not.toHaveBeenCalled();

    maybeRefineSessionTitleOnTurnComplete(photo.sessionId);
    await vi.waitFor(() => expect(flowChatStore.getState().sessions.get(photo.sessionId)?.title).toBe(usefulTitle));
    expect(generate).toHaveBeenCalledExactlyOnceWith(photo.sessionId, '[Image]', expect.any(Number),
      expect.objectContaining({ assistantReply: reply, workspaceId }));
    expect(flowChatStore.getState().sessions.get(empty.sessionId)?.title).toBe('');
  });

  it('excludes subagents from both automatic triggers while titling the same prompt in a real conversation', async () => {
    const generate = vi.spyOn(agentAPI, 'generateSessionTitle').mockResolvedValue(usefulTitle);
    const child = session('child', 'New Session', { sessionKind: 'subagent', dialogTurns: [completedTurn('child', prompt)] });
    const main = session('main', 'New Session', { dialogTurns: [completedTurn('main', prompt)] });
    load(child, main);
    triggerAcpFirstTurnTitleGeneration(child.sessionId, prompt);
    maybeRefineSessionTitleOnTurnComplete(child.sessionId);
    triggerAcpFirstTurnTitleGeneration(main.sessionId, prompt);

    await vi.waitFor(() => expect(flowChatStore.getState().sessions.get(main.sessionId)?.title).toBe(usefulTitle));
    expect(generate).toHaveBeenCalledExactlyOnceWith(main.sessionId, prompt, expect.any(Number), expect.objectContaining({ workspaceId }));
    expect(flowChatStore.getState().sessions.get(child.sessionId)?.title).toBe('New Session');
  });

  describe.each(['ACP first turn', 'turn completion'] as const)('%s', phase => {
    it.each(['   ', '[Image]'])('preserves a text-only title when the host returns %j', async result => {
      const response = Promise.resolve(result);
      const generate = vi.spyOn(agentAPI, 'generateSessionTitle').mockReturnValue(response);
      load(session('text-only', prompt, { titleStatus: 'generating', dialogTurns: [completedTurn('text-only', prompt)] }));
      if (phase === 'ACP first turn') triggerAcpFirstTurnTitleGeneration('text-only', prompt);
      else maybeRefineSessionTitleOnTurnComplete('text-only');
      expect(generate).toHaveBeenCalledExactlyOnceWith('text-only', prompt, expect.any(Number), expect.objectContaining({ workspaceId }));
      await response;
      expect(flowChatStore.getState().sessions.get('text-only')?.title).toBe(prompt);
    });
  });

  it('a title response arriving after a user rename cannot undo the rename', async () => {
    let finish!: (title: string) => void;
    const response = new Promise<string>(resolve => { finish = resolve; });
    const generate = vi.spyOn(agentAPI, 'generateSessionTitle').mockReturnValue(response);
    load(session('renamed', '[Image]', { dialogTurns: [completedTurn('renamed', prompt)] }));
    maybeRefineSessionTitleOnTurnComplete('renamed');
    expect(generate).toHaveBeenCalledExactlyOnceWith('renamed', prompt, expect.any(Number),
      expect.objectContaining({ assistantReply: reply, workspaceId }));
    await flowChatStore.updateSessionTitle('renamed', 'My investigation notes', 'generated');
    finish(usefulTitle);
    await response;
    expect(flowChatStore.getState().sessions.get('renamed')?.title).toBe('My investigation notes');
  });
});
