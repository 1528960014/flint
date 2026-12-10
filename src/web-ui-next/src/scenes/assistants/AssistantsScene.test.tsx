import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { AssistantsScene } from './AssistantsScene';
import { openAssistantChat } from './openAssistantChat';

// Directory/telemetry are exercised through the actual SDK projections. The editor, form,
// and session navigation have their own contract tests; isolate them in this lifecycle suite.
vi.mock('./PersonaEditor', () => ({
  PersonaEditor: ({ workspace }: { workspace: { id: string } }) => <div data-persona-owner={workspace.id} />,
}));
vi.mock('./AssistantConfigDialog', () => ({
  AssistantConfigDialog: ({ workspace }: { workspace?: { id: string } }) =>
    <div role="dialog">{workspace ? `configure:${workspace.id}` : 'create'}</div>,
}));
vi.mock('./openAssistantChat', () => ({ openAssistantChat: vi.fn() }));

const directory = [
  { id: 'ws-1', assistantId: 'a1', name: 'One', identity: { name: 'Author', emoji: '📝' },
    rootPath: '/assistants/one', workspaceKind: 'assistant', harnessType: 'kernel:code', isAvailable: true },
  { id: 'ws-2', assistantId: 'a2', name: 'Two', rootPath: '/assistants/two', workspaceKind: 'assistant' },
];

const overview = {
  missions: [
    { id: 'm1', title: 'Review', status: 'running', leadAssistantId: 'a1' },
    { id: 'm2', title: 'Done', status: 'completed', leadAssistantId: 'a1' },
    { id: 'm3', title: 'Planned', status: 'planned', leadAssistantId: 'a2' },
  ],
  workers: [{ id: 'w1', missionId: 'm1', leadAssistantId: 'a1', status: 'running' }],
  delegations: [{ missionId: 'm1', targetWorkspaceId: 'ws-1', status: 'running' }],
  profiles: [{ assistantId: 'a1', specialties: ['Writing', 'Review'] }],
};

describe('AssistantsScene', () => {
  let host: HTMLDivElement;
  let root: Root;
  let closed: boolean;
  let handlers: Map<string, Set<() => void>>;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    useWorkspaceStore.getState().reset();
    useOrchestrationStore.getState().reset();
    closed = false;
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
    handlers = new Map();
    vi.spyOn(daemonSdk.events, 'listen').mockImplementation((name, listener) => {
      const callback = () => listener(undefined as never);
      const group = handlers.get(name) ?? new Set();
      handlers.set(name, group);
      group.add(callback);
      return () => { group.delete(callback); };
    });
  });

  afterEach(() => {
    if (!closed) act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  const card = (id: string) => host.querySelector<HTMLElement>(`[data-assistant-id="${id}"]`)!;
  const button = (owner: HTMLElement, label: string) =>
    Array.from(owner.querySelectorAll('button')).find(btn => btn.textContent === label || btn.ariaLabel === label)!;
  const render = async () => {
    await act(async () => root.render(<StrictMode><AssistantsScene /></StrictMode>));
  };

  it('joins the real workspace and overview DTOs, counts unique running missions and opens the selected assistant', async () => {
    const invoke = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async command => {
      if (command === 'get_assistant_workspaces') return directory;
      if (command === 'flint_super_agent_overview') return overview;
      throw Error(command);
    });
    await render();
    expect(invoke.mock.calls.map(call => call[0])).toContain('get_assistant_workspaces');
    expect(invoke.mock.calls.map(call => call[0])).toContain('flint_super_agent_overview');
    expect(card('ws-1').textContent).toContain('📝');
    expect(card('ws-1').textContent).toContain('Author');
    expect(card('ws-1').textContent).toContain('运行中任务：1');
    expect(card('ws-1').textContent).toContain('kernel:code');
    expect(card('ws-1').textContent).toContain('#Writing');
    expect(card('ws-2').textContent).toContain('运行中任务：0');

    await act(async () => button(card('ws-2'), '人格文件').click());
    expect(host.querySelector('[data-persona-owner="ws-2"]')).not.toBeNull();
    await act(async () => button(card('ws-2'), '打开对话').click());
    expect(openAssistantChat).toHaveBeenCalledWith(expect.objectContaining({ id: 'ws-2' }));
    await act(async () => button(card('ws-2'), '配置助理：Two').click());
    expect(host.querySelector('[role=dialog]')?.textContent).toBe('configure:ws-2');
  });

  it('does not present stale telemetry as idle, recovers on the next daemon event and detaches on unmount', async () => {
    let offline = true;
    const seenSignals: AbortSignal[] = [];
    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (command, _args, opts) => {
      if (opts?.signal) seenSignals.push(opts.signal);
      if (command === 'get_assistant_workspaces') return directory;
      if (offline) throw Error('overview unavailable');
      return overview;
    });
    await render();
    expect(card('ws-1').textContent).toContain('任务数未知');
    expect(card('ws-1').textContent).not.toContain('空闲');
    expect(button(card('ws-1'), '人格文件').disabled).toBe(false);
    expect(handlers.get('flint://super-agent-updated')?.size).toBe(1);
    offline = false;
    await act(async () => { handlers.get('flint://super-agent-updated')?.forEach(refresh => refresh()); });
    expect(card('ws-1').textContent).toContain('运行中任务：1');
    act(() => root.unmount());
    closed = true;
    expect([...handlers.values()].every(set => !set.size)).toBe(true);
    expect(seenSignals.every(signal => signal.aborted)).toBe(true);
  });

  it('offers creation when the authoritative directory is empty', async () => {
    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async command =>
      command === 'get_assistant_workspaces' ? [] : overview);
    await render();
    expect(host.textContent).toContain('还没有助理');
    await act(async () => button(host, '新建助理').click());
    expect(host.querySelector('[role=dialog]')?.textContent).toBe('create');
  });
});
