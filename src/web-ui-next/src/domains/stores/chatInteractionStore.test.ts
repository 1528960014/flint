import { beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line no-restricted-imports -- unit test importing its own subject
import { useChatInteractionStore } from './chatInteractionStore';

describe('chatInteractionStore', () => {
  beforeEach(() => {
    useChatInteractionStore.getState().resetAll();
  });

  it('isolates drafts, attachments, and model/mode overrides per session', () => {
    const store = useChatInteractionStore.getState();
    store.setDraftText('s1', 'Draft A');
    store.addDraftAttachment('s1', 'src/a.ts');
    store.setSessionModelOverride('s1', 'claude-sonnet');
    store.setSessionModeOverride('s1', 'plan');

    store.setDraftText('s2', 'Draft B');
    store.setSessionModelOverride('s2', 'gemini-pro');

    const state = useChatInteractionStore.getState();
    expect(state.draftsBySession['s1']?.text).toBe('Draft A');
    expect(state.draftsBySession['s1']?.attachmentPaths).toEqual(['src/a.ts']);
    expect(state.draftsBySession['s1']?.modelId).toBe('claude-sonnet');
    expect(state.draftsBySession['s2']?.text).toBe('Draft B');
    expect(state.draftsBySession['s2']?.modelId).toBe('gemini-pro');

    store.clearDraft('s1');
    // Clearing draft keeps session model/mode override intact
    expect(useChatInteractionStore.getState().draftsBySession['s1']?.text).toBe('');
    expect(useChatInteractionStore.getState().draftsBySession['s1']?.modelId).toBe('claude-sonnet');
  });

  it('manages permission approval queues and Scoped Rewind dialog state cleanly', () => {
    const store = useChatInteractionStore.getState();
    store.enqueuePermission({
      requestId: 'perm-1',
      sessionId: 's1',
      toolName: 'run_command',
      commandPreview: 'pnpm test',
      riskLevel: 'medium',
      createdAt: 100,
    });
    store.enqueuePermission({
      requestId: 'perm-2',
      sessionId: 's2',
      toolName: 'write_file',
      filePath: 'README.md',
      createdAt: 110,
    });

    expect(useChatInteractionStore.getState().permissionOrder).toEqual(['perm-1', 'perm-2']);

    store.removePermission('perm-1');
    expect(useChatInteractionStore.getState().permissionOrder).toEqual(['perm-2']);

    store.openRewindDialog({
      sessionId: 's1',
      turnId: 'turn-3',
      checkpointId: 'cp-3', targetTurnIndex: 3, workspacePath: '/work', canRestoreFiles: true, canRewindConversation: true,
    });
    expect(useChatInteractionStore.getState().rewindTarget?.turnId).toBe('turn-3');

    store.closeRewindDialog();
    expect(useChatInteractionStore.getState().rewindTarget).toBeNull();
  });
});
