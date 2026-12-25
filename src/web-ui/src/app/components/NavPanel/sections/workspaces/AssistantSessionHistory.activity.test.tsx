// @vitest-environment jsdom
import React, { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { superAgentApi } from '@/core/super-agent/superAgentApi';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import type { DelegationRecord } from '@/core/super-agent/types';
import { installSessionNavStatusService } from '@/flow_chat/services/sessionNavStatusService';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { sessionActivityStore } from '@/flow_chat/store/sessionActivityStore';
import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import { characterPackService } from '@/infrastructure/config/services/CharacterPackService';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import type { WorkspaceInfo } from '@/shared/types';
import type { SessionActivitySummary, SessionMetadata } from '@/shared/types/session-history';
import AssistantSessionHistory from './AssistantSessionHistory';
import { SidebarAssistantAvatar } from './SidebarAssistantAvatar';

const workspace = { id: 'target-ws', assistantId: 'receiver', name: 'Receiver', rootPath: '/target',
  workspaceKind: 'assistant', identity: { emoji: '🐾' } } as WorkspaceInfo;
const other = { ...workspace, id: 'not-the-target', assistantId: 'other' };
vi.mock('@/infrastructure/contexts/WorkspaceContext', async original => ({
  ...await original<typeof import('@/infrastructure/contexts/WorkspaceContext')>(),
  useWorkspaceContext: () => ({ openedWorkspacesList: [workspace], currentWorkspace: workspace }),
}));
// Exercise production stores/rows, but never open a socket to a local host.
vi.mock('@/infrastructure/api/service-api/ApiClient', async original => {
  const actual = await original<typeof import('@/infrastructure/api/service-api/ApiClient')>();
  return { ...actual, api: { ...actual.api, listen: () => () => {},
    invoke: async (command: string) => command.startsWith('list_') ? [] : undefined } };
});
vi.mock('./assistantSessionPreferences', () => ({
  readAssistantDefaultSession: async () => ({ supported: false, sessionId: null }),
}));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.restoreAllMocks(); });

it('shows an unopened dispatch in the history row and avatar, then honors the terminal event and read receipt', async () => {
  const sessionId = 'flint-delegation-example';
  const turnId = 'delegated-turn';
  const overview = await superAgentApi.overview();
  let run: DelegationRecord = { delegationId: 'example', missionId: 'mission',
    targetAssistantId: 'receiver', targetWorkspaceId: workspace.id,
    title: 'Background work', summary: '', status: 'starting', createdAt: '', updatedAt: '' };
  vi.spyOn(superAgentApi, 'overview').mockImplementation(async () => ({ ...overview, delegations: [run] }));
  // The profiler measures status notifications, not asynchronous avatar art hydration.
  vi.spyOn(characterPackService, 'ensureLoaded').mockResolvedValue(characterPackService.getSnapshot());
  const updated = vi.spyOn(superAgentApi, 'listenUpdated').mockReturnValue(() => {});
  const catalog = workspaceManager.getState();
  vi.spyOn(workspaceManager, 'getState').mockReturnValue({ ...catalog, openedWorkspaces: new Map([[workspace.id, workspace]]) });
  vi.spyOn(configManager, 'getConfigs').mockResolvedValue({});
  vi.spyOn(configManager, 'getOptionalConfig').mockResolvedValue(undefined);
  const metadata: SessionMetadata = { workspaceId: workspace.id, sessionId, sessionName: 'Background work',
    agentType: 'Standard', modelName: '', createdAt: Date.now() - 60_000, lastActiveAt: Date.now() - 60_000,
    turnCount: 0, messageCount: 0, toolCallCount: 0, status: 'active', tags: [] };
  const readMetadata = vi.spyOn(sessionAPI, 'loadSessionMetadata').mockResolvedValue(metadata);
  const adopt = vi.spyOn(flowChatStore, 'ensurePersistedSessionMetadata');
  let activity: SessionActivitySummary = { sessionId, execution: 'idle', pendingApprovals: 0, pendingQuestions: 0 };
  // The expanded list initially answered before dispatch; nothing is open or loaded.
  vi.spyOn(sessionAPI, 'listSessionsPage').mockImplementation(async request => ({
    sessions: [], hasMore: false, totalTopLevelCount: 0, loadedTopLevelCount: 0,
    catalogQuery: request.query, activities: request.sessionIds ? [activity] : [],
  }));
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const release = installSessionNavStatusService();
  const otherRendered = vi.fn();
  const row = () => host.querySelector(`[data-testid="nav-session-item"][data-session-id="${sessionId}"]`);
  const mark = () => row()?.querySelector('[data-status]')?.getAttribute('data-status');
  const avatarRunning = () => !!host.querySelector('[data-target] .assistant-avatar.is-running');
  const selected = flowChatStore.getState().activeSessionId;
  try {
    await act(async () => root.render(<>
      <div data-target><SidebarAssistantAvatar workspace={workspace} name="Receiver" /></div>
      <Profiler id="other" onRender={otherRendered}><SidebarAssistantAvatar workspace={other} name="Other" /></Profiler>
      <AssistantSessionHistory workspace={workspace} isActive />
    </>));
    expect(avatarRunning()).toBe(true);
    expect(flowChatStore.getState().sessions.has(sessionId)).toBe(false);
    expect(row()).toBeNull();
    const initialOtherRenders = otherRendered.mock.calls.length;

    run = { ...run, sessionId, turnId, status: 'running' };
    await act(async () => {
      await useSuperAgentStore.getState().refresh();
      await adopt.mock.results[0].value;
    });
    expect(readMetadata).toHaveBeenCalledExactlyOnceWith(sessionId, workspace.id);
    expect(flowChatStore.getState().sessions.get(sessionId)).toMatchObject({ dialogTurns: [], historyState: 'metadata-only' });
    expect(flowChatStore.getState().activeSessionId).toBe(selected);
    expect(mark()).toBe('running');
    expect(avatarRunning()).toBe(true);

    const bindings = useSuperAgentStore.getState().activeDelegations;
    await act(async () => { updated.mock.calls[0][0]({
      kind: 'delegation_progress', missionId: run.missionId, delegationId: run.delegationId, sessionId, turnId,
      updatedAt: '2026-01-01T00:00:00Z', clearedStall: false, progress: { roundIndex: 30 },
    }); });
    expect(useSuperAgentStore.getState().progressByDelegation[run.delegationId]?.progress.roundIndex).toBe(30);
    expect(useSuperAgentStore.getState().overview?.delegations?.[0].progress).toBeUndefined();
    expect(useSuperAgentStore.getState().activeDelegations).toBe(bindings);
    run = { ...run, progress: { roundIndex: 36 }, updatedAt: '2026-01-02T00:00:00Z' };
    await act(async () => { await useSuperAgentStore.getState().refresh(); });
    expect(useSuperAgentStore.getState().activeDelegations).toBe(bindings);
    expect(useSuperAgentStore.getState().progressByDelegation[run.delegationId]?.progress.roundIndex).toBe(36);
    expect(readMetadata).toHaveBeenCalledTimes(1);

    activity = { ...activity, lastTurn: { turnId, turnIndex: 0, status: 'completed' }, unreadCompletion: 'completed' };
    await act(async () => { sessionActivityStore.observe('local', 'agentic://dialog-turn-completed', { sessionId, turnId }); });
    expect(mark()).toBe('unread');
    expect(avatarRunning()).toBe(false); // the overview still says running
    await act(async () => { sessionActivityStore.acknowledge(sessionId, turnId); });
    expect(mark()).toBeUndefined();
    expect(row()?.querySelector('.openbitfun-nav-panel__inline-item-age')).not.toBeNull();
    expect(avatarRunning()).toBe(false);
    run = { ...run, status: 'completed' };
    await act(async () => { await useSuperAgentStore.getState().refresh(); });
    expect(mark()).toBeUndefined();
    // The same acknowledged session can run again without a delegation.
    activity = {
      ...activity,
      execution: 'running',
      activeTurnId: 'manual',
      lastTurn: { turnId: 'manual', turnIndex: 1, status: 'inprogress' },
      unreadCompletion: undefined,
    };
    await act(async () => {
      sessionActivityStore.observe('local', 'agentic://dialog-turn-started', { sessionId, turnId: 'manual' });
    });
    expect(mark()).toBe('running');
    expect(avatarRunning()).toBe(true);
    activity = {
      ...activity,
      execution: 'error',
      activeTurnId: undefined,
      lastTurn: { turnId: 'manual', turnIndex: 1, status: 'error' },
      unreadCompletion: 'error',
    };
    await act(async () => {
      sessionActivityStore.observe('local', 'agentic://dialog-turn-failed', { sessionId, turnId: 'manual' });
    });
    expect(mark()).toBe('error');
    expect(avatarRunning()).toBe(false);
    expect(otherRendered).toHaveBeenCalledTimes(initialOtherRenders);
  } finally {
    act(() => root.unmount());
    release();
    flowChatStore.removeSession(sessionId);
    useSuperAgentStore.getState().resetForSurface(getActiveSurfaceScope(), false);
    host.remove();
  }
});

it.each(['failed', 'cancelled'] as const)('reconciles a %s delegation once if the folded list missed its terminal event', async status => {
  const sessionId = `flint-delegation-${status}`;
  const turnId = 'bound';
  const overview = await superAgentApi.overview();
  let run: DelegationRecord = { delegationId: status, missionId: 'mission', sessionId, turnId,
    targetAssistantId: 'receiver', targetWorkspaceId: workspace.id, status: 'running',
    title: 'Background work', summary: '', createdAt: '', updatedAt: '' };
  vi.spyOn(superAgentApi, 'overview').mockImplementation(async () => ({ ...overview, delegations: [run] }));
  flowChatStore.addExternalSession(sessionId, 'Background work', 'Standard', workspace.rootPath,
    { workspaceId: workspace.id, persistedHistory: true });
  sessionActivityStore.observe('local', 'agentic://dialog-turn-started', { sessionId, turnId });
  const outcome = status === 'failed' ? 'error' : 'cancelled';
  const read = vi.spyOn(sessionAPI, 'listSessionsPage').mockResolvedValue({
    sessions: [], hasMore: false, totalTopLevelCount: 1, loadedTopLevelCount: 0,
    activities: [{ sessionId, execution: 'idle', pendingApprovals: 0, pendingQuestions: 0,
      lastTurn: { turnId, turnIndex: 0, status: outcome }, unreadCompletion: outcome === 'error' ? 'error' : 'interrupted' }],
  });
  const host = document.createElement('div');
  const root = createRoot(host);
  const release = installSessionNavStatusService();
  try {
    await act(async () => root.render(<SidebarAssistantAvatar workspace={workspace} name="Receiver" />));
    expect(host.querySelector('.assistant-avatar.is-running')).not.toBeNull();
    expect(read).not.toHaveBeenCalled();
    run = { ...run, status };
    await act(async () => {
      await useSuperAgentStore.getState().refresh();
      await vi.waitFor(() => expect(sessionActivityStore.get(sessionId)?.summary?.execution).toBe('idle'));
    });
    expect(host.querySelector('.assistant-avatar.is-running')).toBeNull();
    expect(read).toHaveBeenCalledExactlyOnceWith({ workspaceId: workspace.id, sessionIds: [sessionId], limit: 1 });
  } finally {
    act(() => root.unmount());
    release();
    flowChatStore.removeSession(sessionId);
    useSuperAgentStore.getState().resetForSurface(getActiveSurfaceScope(), false);
  }
});
