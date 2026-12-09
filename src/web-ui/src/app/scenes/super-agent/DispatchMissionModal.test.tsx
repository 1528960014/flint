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

describe('DispatchMissionModal', () => {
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
      reasoningEffort: undefined,
      serviceTier: undefined,
      fastMode: undefined,
      presetId: undefined,
    }));
  });

  it('keeps edited overrides across overview refreshes, including explicit off and a custom preset', async () => {
    vi.spyOn(superAgentApi, 'listAssistantSessions').mockResolvedValue({ assistantId: 'alpha', workspaceId: '', sessions: [] });
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const render = (open: boolean) => act(async () => root.render(
      <DispatchMissionModal open={open} onOpenChange={() => {}} assistants={[{ id: 'alpha', label: 'Alpha' }]}
        projectRepos={[]} defaultLeadId="alpha" defaultCallerTier="chief" templates={[]} submitting={false}
        initialExecution={{ reasoningEffort: 'high', serviceTier: 'custom-tier', fastMode: true }}
        onSubmit={onSubmit}
      />,
    ));
    await render(true);
    const form = document.body.querySelector('form')!;
    const select = (name: string) => form.querySelector<HTMLSelectElement>(`select[name="${name}"]`)!;
    const change = (name: string, value: string) => {
      const field = select(name);
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const input = (node: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true }));
    };
    expect(select('serviceTier').value).toBe('custom-tier');
    act(() => {
      change('reasoningEffort', 'max');
      change('serviceTier', 'priority');
      change('fastMode', 'false');
      input(form.querySelector('[name="presetId"]')!, '  kernel:custom  ');
      input(form.querySelector('[data-testid="sa-dispatch-title-input"]')!, 'Inspect changes');
    });
    await render(true); // New assistant/options object identity must not wipe in-flight edits.
    expect(select('reasoningEffort').value).toBe('max');
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
      reasoningEffort: 'max', serviceTier: 'priority', fastMode: false, presetId: 'kernel:custom',
    }));

    await render(false);
    await render(true);
    const reopened = document.body.querySelector('form')!;
    expect(reopened.querySelector<HTMLSelectElement>('[name="reasoningEffort"]')!.value).toBe('high');
    expect(reopened.querySelector<HTMLInputElement>('[name="presetId"]')!.value).toBe('');
  });
});
