import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { daemonSdk, type SuperAgentOverviewSnapshot } from '@/daemon-sdk';
import { domainEventBus } from '@/domains/events/domainEventBus';
import { useOrchestrationStore } from '../orchestrationStore';

describe('orchestrationStore', () => {
  beforeEach(() => {
    domainEventBus.clear();
    useOrchestrationStore.getState().reset();
  });

  afterEach(() => {
    useOrchestrationStore.getState().reset();
    vi.restoreAllMocks();
  });

  it('hydrates Super Agent overview, normalizes profiles/missions/approvals/alerts/drafts and background jobs', async () => {
    const richOverview = {
      chiefConfig: {
        chiefId: 'chief-1',
        displayName: 'Chief of Staff',
        engine: 'acp:antigravity',
        modelId: 'gemini-pro',
        proactiveEnabled: true,
        maxConcurrentWriteWorkers: 3,
        patrolCooldownSecs: 180,
      },
      profiles: [
        {
          assistantId: 'coder-1',
          displayName: 'Coder',
          engine: 'Standard',
          specialties: ['rust', 'react'],
          activeFocus: ['web-ui-next'],
          totalCompleted: 12,
          totalFailed: 1,
          totalRejected: 0,
        },
      ],
      missions: [
        {
          id: 'm1',
          title: 'Build Store',
          summary: 'Create orchestration store',
          status: 'running',
          leadAssistantId: 'coder-1',
          kind: 'solo',
          dependsOnMissionIds: [],
          artifacts: [{ title: 'orchestrationStore.ts', path: 'src/domains/stores/orchestrationStore.ts' }],
        },
      ],
      workers: [{ id: 'w1', title: 'Coder L0', status: 'running', missionId: 'm1', templateId: 'coder' }],
      pendingApprovals: [
        {
          id: 'apr-1',
          missionId: 'm1',
          title: 'Merge Track D2',
          summary: 'Ready to integrate',
          diffStats: '+240 -12',
          status: 'pending',
        },
      ],
      activeAlerts: [
        {
          id: 'alt-1',
          kind: 'stalled_worker',
          title: 'Worker w1 silent 10m',
          summary: 'No heartbeat',
          severity: 'warning',
          status: 'active',
        },
      ],
      workflowDrafts: [
        {
          id: 'draft-1',
          title: 'Phase 3 Integration',
          summary: 'Wire D1 + D2',
          source: 'chief',
          status: 'draft',
          steps: [{ id: 's1', title: 'Register Scenes', summary: 'Scene registry', leadAssistantId: 'coder-1', dependsOnStepIds: [] }],
        },
      ],
    } as unknown as SuperAgentOverviewSnapshot;

    vi.spyOn(daemonSdk.superAgent, 'getOverview').mockResolvedValue(richOverview);
    vi.spyOn(daemonSdk.superAgent, 'listBackgroundJobs').mockResolvedValue([
      { jobId: 'job-1', title: 'Vitest Suite', status: 'running' },
    ]);

    await useOrchestrationStore.getState().refreshSuperAgent();

    const state = useOrchestrationStore.getState();
    expect(state.chiefConfig?.displayName).toBe('Chief of Staff');
    expect(state.profiles[0]?.status).toBe('busy');
    expect(state.profiles[0]?.totalCompleted).toBe(12);
    expect(state.missions[0]?.missionId).toBe('m1');
    expect(state.missions[0]?.artifacts[0]?.path).toBe('src/domains/stores/orchestrationStore.ts');
    expect(state.approvals[0]?.approvalId).toBe('apr-1');
    expect(state.alerts[0]?.alertId).toBe('alt-1');
    expect(state.workflowDrafts[0]?.draftId).toBe('draft-1');
    expect(state.bgJobs).toHaveLength(1);
  });

  it('uses native mutation results and rehydrates rather than inventing ledger state', async () => {
    const state = useOrchestrationStore.getState();
    const mission = { id: 'm1', title: 'Audit', status: 'running', leadAssistantId: 'a1', kind: 'solo' };
    const overview = { missions: [mission], workers: [], pendingApprovals: [], activeAlerts: [] };
    const commands: Record<string, unknown> = {
      flint_super_agent_dispatch_mission: { mission, workers: [] },
      flint_super_agent_resolve_approvals: { results: [{ approvalId: 'ap1', status: 'conflict_returned', message: 'Conflict on main' }] },
      flint_super_agent_dismiss_alert: { updated: false },
      flint_super_agent_discard_workflow_draft: { discarded: false },
      flint_super_agent_cancel_mission: { cancelledMissionIds: ['m1'] },
      flint_super_agent_launch_workflow_draft: { draft: { id: 'd1' }, missions: [mission] },
      flint_super_agent_run_patrol: { surfacedAlerts: [] },
      flint_super_agent_overview: overview,
      flint_bg_job_list: [{ id: 'j1', title: 'Tests', status: 'running', startedAt: '2026-01-01T00:00:00Z' }],
    };
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async cmd => {
      if (!(cmd in commands)) throw new Error(cmd);
      return commands[cmd];
    });
    const toast = vi.fn();
    domainEventBus.on('toast:push', toast);
    await state.dispatchMission({ leadAssistantId: 'a1', title: ' Audit ', sessionPolicy: 'reuse' });
    expect(rpc).toHaveBeenCalledWith('flint_super_agent_dispatch_mission',
      { request: expect.objectContaining({ callerTier: 'chief', title: 'Audit', leadAssistantId: 'a1', sessionPolicy: 'reuse' }) },
      expect.objectContaining({ idempotent: false }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(useOrchestrationStore.getState().bgJobs[0]?.jobId).toBe('j1');

    commands.flint_super_agent_dispatch_mission = {};
    await expect(state.dispatchMission({ leadAssistantId: 'a1', title: 'No result' })).rejects.toThrow('mission id');
    expect(toast).toHaveBeenCalledTimes(1);
    await expect(state.resolveApproval('ap1', 'approve', ' Review ')).rejects.toThrow('Conflict on main');
    expect(rpc).toHaveBeenCalledWith('flint_super_agent_resolve_approvals',
      { request: { approvalIds: ['ap1'], decision: 'approve', note: 'Review' } }, expect.anything());
    commands.flint_super_agent_resolve_approvals = { results: [{ approvalId: 'ap1', status: 'approved' }] };
    await state.resolveApproval('ap1', 'approve');
    await expect(state.dismissAlert('alt-1', 900)).rejects.toThrow('not updated');
    expect(rpc).toHaveBeenCalledWith('flint_super_agent_dismiss_alert',
      { request: { alertId: 'alt-1', snoozeSecs: 900 } }, expect.anything());
    await expect(state.discardWorkflowDraft('d1')).rejects.toThrow('not discarded');
    mission.status = 'cancelled';
    await state.cancelMission('m1', 'superseded');
    expect(useOrchestrationStore.getState().missions[0]?.status).toBe('cancelled');
    await state.launchWorkflowDraft('d1');
    await state.runPatrol();
    expect(rpc).toHaveBeenCalledWith('flint_super_agent_run_patrol', undefined, expect.objectContaining({ idempotent: false }));
  });

  it('projects worker membership, scoped skill policy and current MCP state from native RPCs', async () => {
    let running = ['sp1'];
    const policy = { globallyDisabledUserSkillKeys: [] as string[], globallyDisabledProjectSkillKeys: [] as string[] };
    const server = { id: 's1', name: 'Adapter', transport: 'stdio', enabled: true, status: 'Uninitialized', startSupported: true };
    const rpc = vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (cmd, args) => {
      const req = args?.request as Record<string, unknown>;
      switch (cmd) {
        case 'flint_spark_list': return [{ id: 'sp1', name: 'Timer', version: 2, updated_at: 42 }, { id: 'sp2', name: 'Notes' }];
        case 'flint_spark_worker':
          if (req.op === 'listRunning') return running;
          if (req.op === 'restart') return { sparkId: req.sparkId }; // best effort; not a live worker
          if (req.op === 'stop') { running = []; return null; }
          throw new Error('Invalid worker op');
        case 'flint_spark_pip_open':
          if (args?.appId !== 'sp2') throw new Error('Invalid Spark PiP app id');
          return null;
        case 'flint_spark_pip_snap':
        case 'flint_spark_pip_close': return null;
        case 'get_skill_configs': return [{ key: 'project:lint', name: 'Lint', level: 'project', path: '/repo/skills/lint' }];
        case 'get_global_skill_settings': return policy;
        case 'set_global_skill_disabled': policy.globallyDisabledProjectSkillKeys = ['project:lint']; return policy;
        case 'get_mcp_servers': return [server];
        case 'toggle_mcp_server': return { ...server, enabled: req.enabled, status: 'Stopped' };
        case 'start_mcp_server': return null;
        case 'get_mcp_server': return { ...server, status: 'Failed', statusMessage: 'Transport closed' };
        default: throw new Error(cmd);
      }
    });
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([]);
    vi.spyOn(daemonSdk.acp, 'getAuthStatus').mockRejectedValue(new Error('Auth unavailable'));
    const state = useOrchestrationStore.getState();
    const current = useOrchestrationStore.getState;
    await state.refreshSparks();
    expect(current().sparks[0]).toMatchObject({ sparkId: 'sp1', version: '2', updatedAt: 42, status: 'running' });
    await expect(state.startSpark('sp2')).rejects.toThrow('did not start');
    expect(current().sparks[1]?.status).toBe('idle');
    running.push('sp2');
    await state.startSpark('sp2');
    expect(current().sparks[1]?.status).toBe('running');
    await state.stopSpark('sp1');
    expect(current().sparks[0]?.status).toBe('idle');
    await expect(state.openSparkPip('bad-id')).rejects.toThrow();
    expect(current().activePipSparkId).toBeNull();
    await state.openSparkPip('sp2', { width: 380 });
    expect(rpc).toHaveBeenCalledWith('flint_spark_pip_open', { appId: 'sp2', width: 380 }, expect.objectContaining({ hostLocal: true }));
    expect(current().sparks[1]?.pipOpen).toBe(true);
    await state.snapSparkPip('tl');
    expect(current().pipCorner).toBe('tl');
    await state.closeSparkPip();
    expect(current().activePipSparkId).toBeNull();

    const scope = { workspaceId: 'ws1', workspacePath: '/repo' };
    await state.refreshExtensions(scope);
    expect(current().extensionsError).toBe('Auth unavailable');
    expect(current().skills[0]?.disabled).toBe(false);
    await state.toggleSkill('project:lint', true, scope);
    expect(current().skills[0]?.disabled).toBe(true);
    expect(rpc).toHaveBeenCalledWith('set_global_skill_disabled',
      { request: { ...scope, disabled: true, skillKey: 'project:lint' } }, expect.anything());
    await state.controlMcpServer('s1', 'start');
    expect(current().mcpServers[0]).toMatchObject({ status: 'Failed', statusMessage: 'Transport closed' });
    await state.toggleMcpServer('s1', false);
    expect(current().mcpServers[0]).toMatchObject({ enabled: false, status: 'Stopped' });
    await state.refreshExtensions();
    expect(rpc).toHaveBeenLastCalledWith('get_mcp_servers', undefined, expect.anything());
    expect(rpc).toHaveBeenCalledWith('get_skill_configs', { request: scope }, expect.anything());
  });

  it('binds daemon events with reference counting and handles spark-pip events incrementally', () => {
    const listeners = new Map<string, (payload: unknown) => void>();
    const unlistenSpies: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(daemonSdk.events, 'listen').mockImplementation((event, cb) => {
      listeners.set(event, cb as (payload: unknown) => void);
      const unlisten = vi.fn();
      unlistenSpies.push(unlisten);
      return unlisten;
    });
    const refreshOverviewSpy = vi.spyOn(daemonSdk.superAgent, 'getOverview').mockResolvedValue({
      missions: [],
      workers: [],
      approvals: [],
      alerts: [],
    });
    vi.spyOn(daemonSdk.superAgent, 'listBackgroundJobs').mockResolvedValue([]);

    useOrchestrationStore.setState({
      sparks: [{ sparkId: 'sp-1', name: 'Timer', description: '', pinned: false, status: 'idle', pipOpen: false }],
    });

    const unbindA = useOrchestrationStore.getState().bindDaemonEvents();
    const unbindB = useOrchestrationStore.getState().bindDaemonEvents();

    listeners.get('flint://spark-pip-changed')?.({ appId: 'sp-1', corner: 'tl', visible: true });
    expect(useOrchestrationStore.getState().pipCorner).toBe('tl');
    expect(useOrchestrationStore.getState().activePipSparkId).toBe('sp-1');
    expect(useOrchestrationStore.getState().sparks[0]?.pipOpen).toBe(true);

    listeners.get('spark-pip-closed')?.({});
    expect(useOrchestrationStore.getState().activePipSparkId).toBeNull();

    listeners.get('flint://super-agent-updated')?.({});
    expect(refreshOverviewSpy).toHaveBeenCalledTimes(1);

    // reset() must clear store state without tearing down live mounted scene bindings
    useOrchestrationStore.getState().reset();
    expect(unlistenSpies.every(fn => fn.mock.calls.length === 0)).toBe(true);
    listeners.get('flint://super-agent-updated')?.({});
    expect(refreshOverviewSpy).toHaveBeenCalledTimes(2);

    unbindA();
    expect(unlistenSpies.every(fn => fn.mock.calls.length === 0)).toBe(true);
    unbindB();
    expect(unlistenSpies.every(fn => fn.mock.calls.length === 1)).toBe(true);
  });
});
