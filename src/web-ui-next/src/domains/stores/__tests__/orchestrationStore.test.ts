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

  it('dispatches missions, resolves approvals, dismisses/snoozes alerts, cancels missions, and launches drafts', async () => {
    const rpcSpy = vi.spyOn(daemonSdk.rpc, 'invoke').mockResolvedValue({});
    const cancelSpy = vi.spyOn(daemonSdk.superAgent, 'cancelMission').mockResolvedValue();
    const dismissSpy = vi.spyOn(daemonSdk.superAgent, 'dismissAlert').mockResolvedValue();
    const patrolSpy = vi.spyOn(daemonSdk.superAgent, 'runPatrol').mockResolvedValue({});
    vi.spyOn(daemonSdk.superAgent, 'getOverview').mockResolvedValue({
      missions: [{ missionId: 'm1', title: 'Task 1', status: 'running', leadAssistantId: 'a1' }],
      workers: [],
      approvals: [{ id: 'apr-1', title: 'Review', summary: 'Diff', status: 'pending' }],
      alerts: [
        { alertId: 'alt-1', kind: 'stalled_worker', title: 'Stalled', detail: 'Check', severity: 'warning' },
        { alertId: 'alt-2', kind: 'cross_assistant_conflict', title: 'Conflict', detail: 'Overlap', severity: 'danger' },
      ],
    });
    vi.spyOn(daemonSdk.superAgent, 'listBackgroundJobs').mockResolvedValue([]);

    await useOrchestrationStore.getState().refreshSuperAgent();

    const toasts: string[] = [];
    domainEventBus.on('toast:push', t => toasts.push(t.title));

    await useOrchestrationStore.getState().dispatchMission({
      leadAssistantId: 'a1',
      title: 'Run Audits',
      doneMeans: 'Zero lint errors',
      sessionPolicy: 'reuse',
    });
    expect(rpcSpy).toHaveBeenCalledWith(
      'flint_super_agent_dispatch_mission',
      expect.objectContaining({
        callerTier: 'chief',
        leadAssistantId: 'a1',
        title: 'Run Audits',
        sessionPolicy: 'reuse',
      }),
      expect.objectContaining({ idempotent: false }),
    );
    expect(toasts).toContain('已派发任务');

    await useOrchestrationStore.getState().resolveApproval('apr-1', 'approve', 'Looks clean');
    expect(rpcSpy).toHaveBeenCalledWith(
      'flint_super_agent_resolve_approvals',
      { approvalIds: ['apr-1'], decision: 'approve', note: 'Looks clean' },
      expect.any(Object),
    );

    await useOrchestrationStore.getState().dismissAlert('alt-1');
    expect(dismissSpy).toHaveBeenCalledWith('alt-1');
    expect(useOrchestrationStore.getState().alerts.map(a => a.alertId)).toEqual(['alt-2']);

    await useOrchestrationStore.getState().dismissAlert('alt-2', 900);
    expect(rpcSpy).toHaveBeenCalledWith(
      'flint_super_agent_dismiss_alert',
      { alertId: 'alt-2', snoozeSecs: 900 },
      expect.any(Object),
    );
    expect(useOrchestrationStore.getState().alerts).toHaveLength(0);

    await useOrchestrationStore.getState().cancelMission('m1', 'superseded');
    expect(cancelSpy).toHaveBeenCalledWith('m1', 'superseded');
    expect(useOrchestrationStore.getState().missions[0]?.status).toBe('cancelled');

    await useOrchestrationStore.getState().launchWorkflowDraft('draft-1');
    expect(rpcSpy).toHaveBeenCalledWith(
      'flint_super_agent_launch_workflow_draft',
      { draftId: 'draft-1' },
      expect.any(Object),
    );

    await useOrchestrationStore.getState().runPatrol();
    expect(patrolSpy).toHaveBeenCalledTimes(1);
  });

  it('manages Sparks runtime, PiP window controls, Skills, Assistants/ACP, and MCP servers', async () => {
    vi.spyOn(daemonSdk.sparks, 'list').mockResolvedValue([
      { sparkId: 'sp-1', name: 'Pomodoro', description: 'Focus timer', pinned: true },
      { sparkId: 'sp-2', name: 'JSON Lab', description: 'Formatter' },
    ]);
    const openPipSpy = vi.spyOn(daemonSdk.sparks, 'openPip').mockResolvedValue();
    const snapPipSpy = vi.spyOn(daemonSdk.sparks, 'snapPip').mockResolvedValue();
    const closePipSpy = vi.spyOn(daemonSdk.sparks, 'closePip').mockResolvedValue();
    vi.spyOn(daemonSdk.workspace, 'getAssistants').mockResolvedValue([
      { id: 'ast-1', name: 'Researcher', rootPath: '/ast/1', kind: 'assistant' },
    ]);
    vi.spyOn(daemonSdk.acp, 'getAuthStatus').mockResolvedValue({
      authenticated: true,
      activeAccountId: 'acc-1',
      accounts: [{ id: 'acc-1', email: 'dev@flint.local', active: true }],
    });

    vi.spyOn(daemonSdk.rpc, 'invoke').mockImplementation(async (command: string) => {
      if (command === 'flint_spark_worker') return ['sp-1'];
      if (command === 'get_skill_configs') {
        return [{ key: 'user:lint-check', name: 'Lint Check', description: 'Static checks', level: 'user' }];
      }
      if (command === 'get_global_skill_settings') {
        return { globallyDisabledUserSkillKeys: [], globallyDisabledProjectSkillKeys: [] };
      }
      if (command === 'get_mcp_servers') {
        return [{ id: 'mcp-1', name: 'Flint Orchestration', serverType: 'stdio', enabled: true, status: 'Connected', toolCount: 12 }];
      }
      return {};
    });

    await useOrchestrationStore.getState().refreshSparks();
    expect(useOrchestrationStore.getState().sparks[0]?.status).toBe('running');
    expect(useOrchestrationStore.getState().sparks[1]?.status).toBe('idle');

    await useOrchestrationStore.getState().startSpark('sp-2');
    expect(useOrchestrationStore.getState().sparks[1]?.status).toBe('running');
    await useOrchestrationStore.getState().stopSpark('sp-1');
    expect(useOrchestrationStore.getState().sparks[0]?.status).toBe('idle');

    await useOrchestrationStore.getState().openSparkPip('sp-2', { width: 380, height: 480 });
    expect(openPipSpy).toHaveBeenCalledWith('sp-2', { width: 380, height: 480 });
    expect(useOrchestrationStore.getState().activePipSparkId).toBe('sp-2');

    await useOrchestrationStore.getState().snapSparkPip('tr');
    expect(snapPipSpy).toHaveBeenCalledWith('tr');
    expect(useOrchestrationStore.getState().pipCorner).toBe('tr');

    await useOrchestrationStore.getState().closeSparkPip();
    expect(closePipSpy).toHaveBeenCalledTimes(1);
    expect(useOrchestrationStore.getState().activePipSparkId).toBeNull();

    await useOrchestrationStore.getState().refreshExtensions({ workspaceId: 'ws-1' });
    expect(useOrchestrationStore.getState().skills).toHaveLength(1);
    expect(useOrchestrationStore.getState().mcpServers).toHaveLength(1);
    expect(useOrchestrationStore.getState().assistants).toHaveLength(1);
    expect(useOrchestrationStore.getState().acpAuth?.authenticated).toBe(true);

    await useOrchestrationStore.getState().toggleSkill('user:lint-check', true, { workspaceId: 'ws-1' });
    expect(useOrchestrationStore.getState().skills[0]?.disabled).toBe(true);

    await useOrchestrationStore.getState().toggleMcpServer('mcp-1', false);
    expect(useOrchestrationStore.getState().mcpServers[0]?.enabled).toBe(false);
    expect(useOrchestrationStore.getState().mcpServers[0]?.status).toBe('Stopped');

    await useOrchestrationStore.getState().controlMcpServer('mcp-1', 'start');
    expect(useOrchestrationStore.getState().mcpServers[0]?.status).toBe('Connected');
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

    listeners.get('flint://spark-pip-changed')?.({ sparkId: 'sp-1' });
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
