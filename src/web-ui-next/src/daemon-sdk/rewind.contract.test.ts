import { expect, it, vi } from 'vitest';
import { createChatDomain } from '@/daemon-sdk/domains/chat';
import type { DaemonRpcClient } from '@/daemon-sdk/rpcClient';

it.each([['conversation_only', 'conversation'], ['code_and_conversation', 'conversationAndWorkspace']] as const)(
  'maps %s and storage index (including zero) to the public checkpoint bridge DTO', async (rewindMode, workspaceScope) => {
    const recovery = { status: 'recovery_required', mutationId: 'm', reason: 'restore failed', affectedFiles: ['a'] };
    const invoke = vi.fn().mockResolvedValue(recovery);
    const chat = createChatDomain({ invoke } as unknown as DaemonRpcClient);
    const scope = { sessionId: 's', workspaceId: 'w', workspacePath: '/work' };
    expect(await chat.rewindToTurn({ ...scope, targetTurnId: 't', targetTurnIndex: 0, rewindMode })).toEqual(recovery);
    expect(invoke).toHaveBeenCalledWith('rewind_session_to_turn', { request: {
      ...scope, targetTurnId: 't', expectedStorageTurnIndex: 0, workspaceScope,
    } }, expect.objectContaining({ idempotent: false }));
  });
