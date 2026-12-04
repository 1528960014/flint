import { describe, expect, it } from 'vitest';
import { FlowChatStore } from './FlowChatStore';

describe('FlowChatStore.syncAssistantHarness', () => {
  it('dynamically adapts draft/empty assistant sessions across builtin and ACP engines without mutating historical sessions', () => {
    const store = FlowChatStore.getInstance();
    const workspaceId = 'ws-adaptive-test';

    store.createSession(
      'draft-1',
      { workspaceId, workspacePath: '/assistants/test', agentType: 'Claw', modelName: 'glm-5.3-flash-2' },
      'Claw',
      'New Session',
      undefined,
      { workspaceId, workspacePath: '/assistants/test', phase: 'editing' } as any,
    );
    store.createSession(
      'hist-1',
      { workspaceId, workspacePath: '/assistants/test', agentType: 'Claw', modelName: 'legacy-model' },
      'Claw',
      'Old Session',
    );
    // Mark hist-1 as historical with persisted turns
    store['setState']((prev: any) => {
      const next = new Map(prev.sessions);
      const h = next.get('hist-1');
      if (h) next.set('hist-1', { ...h, isHistorical: true, persistedTurnCount: 5 });
      return { ...prev, sessions: next };
    });
    const initialHistMode = store.getState().sessions.get('hist-1')?.mode;

    // 1. Switch engine: builtin -> antigravity (clears old builtin model)
    store.syncAssistantHarness(workspaceId, 'antigravity', '');
    let draft = store.getState().sessions.get('draft-1');
    expect(draft?.mode).toBe('acp:antigravity');
    expect(draft?.config.agentType).toBe('acp:antigravity');
    expect(draft?.config.modelName).toBeUndefined();

    // 2. Select antigravity model
    store.syncAssistantHarness(workspaceId, 'antigravity', 'gemini-4-neon');
    draft = store.getState().sessions.get('draft-1');
    expect(draft?.config.modelName).toBe('gemini-4-neon');

    // 3. Switch engine: antigravity -> builtin (clears old ACP model)
    store.syncAssistantHarness(workspaceId, 'builtin', '');
    draft = store.getState().sessions.get('draft-1');
    expect(draft?.mode).toBe('Claw');
    expect(draft?.config.agentType).toBe('Claw');
    expect(draft?.config.modelName).toBeUndefined();

    // 4. Historical session remains untouched
    const hist = store.getState().sessions.get('hist-1');
    expect(hist?.mode).toBe(initialHistMode);
    expect(hist?.config.modelName).toBe('legacy-model');
  });
});
