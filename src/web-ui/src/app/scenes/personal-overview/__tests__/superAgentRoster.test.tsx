// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  superAgentApi, useSuperAgentStore,
  type ApprovalItem, type DelegationRecord, type MissionRecord, type SuperAgentOverview, type WorkerRunRecord,
} from '@/core/super-agent';
import DispatchMissionModal from '../../super-agent/DispatchMissionModal';
import SuperAgentLivePane from '../../super-agent/SuperAgentLivePane';
import SuperAgentOpsPanel from '../../super-agent/SuperAgentOpsPanel';
import SuperAgentScene from '../../super-agent/SuperAgentScene';

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }), initReactI18next: { type: '3rdParty', init: () => {} } };
});
vi.mock('@/infrastructure/contexts/WorkspaceContext', () => {
  const ws = (assistantId: string, id: string, name: string, harnessType: string) =>
    ({ assistantId, id, name, harnessType, rootPath: '/' + id, workspaceKind: 'assistant' });
  const live = [ws('Case-ID', 'WS-A', 'Twin', 'builtin'), ws('Twin', 'WS-B', 'Twin', 'omp')];
  const all = [...live, ws('closed', 'WS-C', 'Archive', 'builtin')];
  return { useWorkspaceContext: () => ({ assistantWorkspacesList: live, allAssistantWorkspacesList: all }) };
});
// Observe the scene's projections, not the independent scans inside its children or artifact collector.
vi.mock('../../super-agent/SuperAgentChiefPane', () => ({ default: () => null }));
vi.mock('../../super-agent/SuperAgentOpsPanel', () => ({ default: vi.fn(() => null) }));
vi.mock('../../super-agent/SuperAgentLivePane', () => ({ default: vi.fn(() => null) }));
vi.mock('../../super-agent/SuperAgentApprovalDock', () => ({ default: () => null }));
vi.mock('../../super-agent/DispatchMissionModal', () => ({ default: vi.fn(() => null) }));
vi.mock('../../super-agent/superAgentArtifacts', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../super-agent/superAgentArtifacts')>(),
  collectSuperAgentArtifacts: () => [{ id: 'artifact', assistantId: ' Twin ' }],
}));

function worker(leadAssistantId: string, title: string, status: WorkerRunRecord['status'] = 'running'): WorkerRunRecord {
  return {
    id: title, missionId: 'm', leadAssistantId, title, status, templateId: '', roleName: '', engine: '',
    layer: 0, usesWorktree: false, dependsOn: [], retryRound: 0, startedAt: '', updatedAt: '',
    mandate: { goal: '', allowedPaths: [], forbiddenPaths: [], doneMeans: '', isolateWorktree: false, readonly: true },
  };
}
function delegation(targetAssistantId: string, targetWorkspaceId: string, title: string): DelegationRecord {
  return { delegationId: title, missionId: 'm', targetAssistantId, targetWorkspaceId, title,
    status: 'running', summary: '', createdAt: '', updatedAt: '' };
}
function mission(leadAssistantId: string, title: string, status: MissionRecord['status']): MissionRecord {
  return { id: title, leadAssistantId, title, status, kind: 'solo', delegatedByChief: true,
    summary: '', retryCount: 0, maxRetries: 0, createdAt: '', updatedAt: '' };
}
function approval(leadAssistantId: string, status: ApprovalItem['status']): ApprovalItem {
  return { id: leadAssistantId + status, missionId: 'm', leadAssistantId, status, title: 'Review',
    kind: 'decision', summary: '', options: [], createdAt: '' };
}

const board = () => vi.mocked(SuperAgentOpsPanel).mock.lastCall![0];
const dispatch = () => vi.mocked(DispatchMissionModal).mock.lastCall![0];
const livePane = () => vi.mocked(SuperAgentLivePane).mock.lastCall![0];

describe('Super Agent roster activity', () => {
  const initial = useSuperAgentStore.getState();
  let root: Root;
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    useSuperAgentStore.setState({ ensureSubscribed: () => () => {} });
    root = createRoot(document.createElement('div'));
  });
  afterEach(() => {
    act(() => root.unmount());
    useSuperAgentStore.setState(initial, true);
    vi.unstubAllGlobals();
  });
  async function mount(rows: Partial<SuperAgentOverview>) {
    useSuperAgentStore.setState({ overview: { ...await superAgentApi.overview(), ...rows } });
    act(() => root.render(<SuperAgentScene />));
  }
  function update(rows: Partial<SuperAgentOverview>) {
    act(() => useSuperAgentStore.setState(({ overview }) => ({ overview: { ...overview!, ...rows } })));
  }

  it('attributes each row once per matching assistant and retains live/history order and task priority', async () => {
    await mount({
      profiles: [{ assistantId: 'past', displayName: 'Past', engine: 'builtin', specialties: [], notes: '',
        preferredWorkerEngines: [], totalCompleted: 0, totalFailed: 0, totalRejected: 0, recentPitfalls: [], updatedAt: '' }],
      workers: [worker('case-id', 'Wrong id case'), worker('ws-a', 'Wrong workspace case'),
        worker(' WS-A ', 'First worker'), worker(' tWiN ', 'Shared worker', 'queued'), worker('pAsT', 'Historic worker')],
      delegations: [delegation(' Twin ', 'WS-A', 'First delegation'), delegation('Case-ID', 'WS-C', 'Second delegation'),
        delegation('unknown', 'ws-b', 'Wrong workspace case'),
        { ...delegation('unknown', '', 'No owner'), targetWorkspaceId: undefined }],
      pendingApprovals: [approval('WS-A', 'pending'), approval('TWIN', 'pending'), approval('Twin', 'needs_review'),
        approval('closed', 'pending')],
      missions: [mission('Twin', 'Planned', 'planned'), mission('Case-ID', 'First mission', 'needs_approval'),
        mission('WS-A', 'Second mission', 'running'), mission('WS-C', 'Historic mission', 'running')],
    });
    const summary = () => board().assistantLookup!.map((a) =>
      [a.id, a.status, a.activeCount, a.pendingApprovalCount, a.currentTask]);
    expect(board().assistants.map((a) => a.displayLabel)).toEqual(['Twin · Standard', 'Twin · OMP']);
    expect(summary()).toEqual([
      ['Case-ID', 'running', 4, 2, 'First delegation'],
      ['Twin', 'running', 2, 1, 'First delegation'],
      ['closed', 'running', 1, 1, 'Second delegation'],
      ['past', 'running', 1, 0, 'Historic worker'],
    ]);
    // Earlier name match wins over a later exact ID for single-owner lookups.
    expect(dispatch().upstreamMissions?.map((m) => m.label)).toEqual([
      'Twin · Standard · Planned', 'Twin · Standard · First mission', 'Twin · Standard · Second mission',
      'Archive · Historic mission',
    ]);

    update({ delegations: [] });
    expect(summary()[0]).toEqual(['Case-ID', 'running', 2, 2, 'First worker']);
    expect(summary()[2]).toEqual(['closed', 'warn', 0, 1, 'Historic mission']);
    update({ workers: [] });
    expect(summary()[0]).toEqual(['Case-ID', 'warn', 0, 2, 'First mission']);
    update({ pendingApprovals: [], missions: [] });
    expect(summary()[0]).toEqual(['Case-ID', 'idle', 0, 0, '']);

    act(() => board().onOpenLiveTarget({ type: 'assistant', assistantId: 'Case-ID' }));
    expect(livePane().hasAssistantArtifacts).toBe(true);
    act(() => livePane().onOpenLiveTarget?.({ type: 'assistant', assistantId: 'Twin' }));
    expect(livePane().hasAssistantArtifacts).toBe(false);
  });

  it('does not revisit unchanged activity slices or upstream options for a delegation progress update', async () => {
    function trackStatus<T extends { status: string }>(row: T) {
      const read = vi.fn(() => row.status);
      return { read, row: { ...row, get status(): T['status'] { return read(); } } };
    }
    const w = trackStatus(worker('WS-A', 'Worker'));
    const a = trackStatus(approval('Twin', 'pending'));
    const m = trackStatus(mission('Case-ID', 'Mission', 'running'));
    const d = delegation('Twin', 'WS-B', 'Delegation');
    await mount({ workers: [w.row], pendingApprovals: [a.row], missions: [m.row], delegations: [d] });
    const upstream = dispatch().upstreamMissions;
    for (const { read } of [w, a, m]) {
      expect(read).toHaveBeenCalled();
      read.mockClear();
    }
    const next = trackStatus({ ...d, progress: { roundIndex: 2 } });
    update({ delegations: [next.row] });
    expect(next.read).toHaveBeenCalledTimes(1);
    for (const { read } of [w, a, m]) expect(read).not.toHaveBeenCalled();
    expect(dispatch().upstreamMissions).toBe(upstream);
    expect(board().overview?.delegations?.[0].progress?.roundIndex).toBe(2);
  });
});
