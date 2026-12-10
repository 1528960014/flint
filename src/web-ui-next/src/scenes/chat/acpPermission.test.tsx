import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { ChatStreamCoordinator } from '@/domains/chat-engine';
import { useChatInteractionStore } from '@/domains/stores/chatInteractionStore';
import { useChatStreamStore } from '@/domains/stores/chatStreamStore';
import { PermissionApprovalBar } from './PermissionApprovalBar';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useChatInteractionStore.getState().resetAll();
});

it('renders only offered ACP options and resolves the selected permission, not a kernel request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const coordinator = new ChatStreamCoordinator();
  const sessionId = 'opaque-session-id', permissionId = 'acp_permission_uuid';
  const choices = [
    { optionId: 'policy-id-9', name: 'Do not run', kind: 'reject_always' },
    { optionId: 'policy-id-2', name: 'Permit for this run', kind: 'allow_once' },
  ];
  coordinator.handleEvent('backend-event-acppermissionrequest', {
    value: { sessionId, permissionId, toolCall: { title: 'Update file' }, options: choices },
  });
  // An unrelated kernel snapshot must not discard the ACP request or its options.
  useChatInteractionStore.getState().syncSessionPermissions(sessionId, []);
  const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValueOnce({ permissionId: 'other', resolved: true })
    .mockResolvedValueOnce({ permissionId, resolved: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PermissionApprovalBar sessionId={sessionId} />));
    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.map(button => button.textContent)).toEqual(choices.map(choice => choice.name));
    await act(async () => buttons[1]!.click());
    expect(invoke).toHaveBeenLastCalledWith('submit_acp_permission_response', {
      request: { permissionId, optionId: 'policy-id-2', approve: true },
    }, expect.objectContaining({ idempotent: false }));
    expect(useChatInteractionStore.getState().pendingPermissionsById[permissionId]).toBeDefined();
    await act(async () => buttons[0]!.click());
    expect(invoke).toHaveBeenLastCalledWith('submit_acp_permission_response', {
      request: { permissionId, optionId: 'policy-id-9', approve: false },
    }, expect.objectContaining({ idempotent: false }));
    expect(container.querySelector('button')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    coordinator.stop();
    useChatStreamStore.getState().clearSession(sessionId);
  }
});
