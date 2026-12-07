// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DispatchMissionModal from './DispatchMissionModal';
import { superAgentApi } from '@/core/super-agent/superAgentApi';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

describe('DispatchMissionModal session reuse selector', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('loads target assistant historical sessions and defaults Chief delegation to auto session reuse', async () => {
    const listSpy = vi.spyOn(superAgentApi, 'listAssistantSessions').mockResolvedValue({
      assistantId: 'alpha',
      workspaceId: 'ws-alpha',
      sessions: [
        {
          sessionId: 'sess-relay-99',
          title: '清理多余镜像和备份并保留中转站',
          assistantId: 'alpha',
          workspaceId: 'ws-alpha',
          agentType: 'Standard',
          modelName: 'gpt-6',
          status: 'active',
          turnCount: 16,
          messageCount: 48,
          lastActiveAt: 1796570000000,
          lastTurnStatus: 'completed',
        },
      ],
    });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <DispatchMissionModal
          open
          onOpenChange={onOpenChange}
          assistants={[{ id: 'alpha', label: '魔王护', engine: 'Standard' }]}
          projectRepos={[]}
          defaultLeadId="alpha"
          defaultCallerTier="chief"
          templates={[]}
          submitting={false}
          onSubmit={onSubmit}
        />,
      );
    });

    expect(listSpy).toHaveBeenCalledWith({
      assistantId: 'alpha',
      limit: 15,
      includeArchived: false,
    });

    const titleInput = document.body.querySelector<HTMLInputElement>(
      '[data-testid="sa-dispatch-title-input"]',
    );
    expect(titleInput).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(titleInput, '更新中转站镜像');
      titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const form = document.body.querySelector<HTMLFormElement>('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      callerTier: 'chief',
      leadAssistantId: 'alpha',
      title: '更新中转站镜像',
      sessionPolicy: 'auto',
      targetSessionId: undefined,
    }));
  });
});
