import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { daemonSdk } from '@/daemon-sdk';
import { dispatchTargets } from './dispatchTargets';
import type { AssistantProfileView } from '@/domains/stores/orchestrationStore';
import { useOrchestrationStore } from '@/domains/stores/orchestrationStore';
import { SuperAgentScene } from './SuperAgentScene';
import { QuickDispatchDialog } from './QuickDispatchDialog';
import { ChiefSearchPane } from './ChiefSearchPane';
import { button, click, deferred, field, fill, harness, rpcStub } from './sceneTestHarness';
import { cacheHit, readDelegation, type Row } from './commandApi';

const profile = (id: string): AssistantProfileView => ({ assistantId: id, displayName: id, engine: 'standard',
  status: 'idle', personaSummary: '', specialties: [], activeFocus: [], totalCompleted: 0, totalFailed: 0, totalRejected: 0 });
const mission = (id: string, status = 'running'): Row => ({ id, title: id, summary: 'Full ' + id, status, kind: 'solo',
  leadAssistantId: 'alpha', workspacePath: '/project', artifacts: [], dependsOnMissionIds: [] });
const step = (id: string): Row => ({ id, title: id, summary: 'Step ' + id, leadAssistantId: 'alpha', dependsOnStepIds: [] });
const session = (id: string) => ({ assistantId: id, sessions: [{ assistantId: id, sessionId: id + '-session', title: id + ' history', status: 'active' }] });

/** Public wire fixtures (camelCase/id), not pre-filled UI projections. Let the real store/SDK
 * parse overview updates, verify acknowledgements and refresh after every command. */
function backend(handlers: Record<string, (request: Row) => unknown> = {}) {
  const data = { missions: [mission('upstream')], workers: [] as Row[], delegations: [] as Row[],
    profiles: [profile('alpha'), profile('beta')], workflowDrafts: [] as Row[], pendingApprovals: [] as Row[], activeAlerts: [] as Row[] };
  const wire = rpcStub((cmd, r) => {
    if (handlers[cmd]) return handlers[cmd]!(r);
    switch (cmd) {
      case 'flint_super_agent_overview':
        return { ...data,
          missions: data.missions.filter(m => !r.missionId || r.missionId === m.id).map(m => ({ ...m, summary: r.missionId ? m.summary : 'Preview' })),
          workers: data.workers.filter(w => !r.missionId || r.missionId === w.missionId),
          delegations: data.delegations.filter(d => !r.missionId || r.missionId === d.missionId)
            .map(d => ({ ...d, lastReport: !r.missionId && d.lastReport ? 'Preview report' : d.lastReport })),
          historyTotals: r.missionId ? {} : { recentTerminalWindow: 20 } };
      case 'flint_bg_job_list': case 'get_model_configs': return [];
      case 'flint_super_agent_list_sessions': return session(String(r.assistantId));
      default: throw new Error('Unexpected RPC: ' + cmd);
    }
  });
  return { data, wire };
}
const center = <SuperAgentScene sessionId="chief-session" workspaceId="project" workspacePath="/project" />;

describe('command center contract interactions', () => {
  const ui = harness();
  const tab = (id: string) => click(ui.query('[role="tab"][id$="' + id + '"]'));
  it('chains from a live outlet, sends all execution fields through the SDK and replays the exact confirmed order on retry', async () => {
    const orders: Row[] = [];
    const { data, wire } = backend({ flint_super_agent_dispatch_mission: r => {
      orders.push({ ...r });
      const m = { ...mission('sent-' + orders.length, 'failed'), leadAssistantId: r.leadAssistantId, title: r.title };
      data.missions.push(m); return { mission: m };
    } });
    await ui.render(center);
    await click(button('接续派单：upstream'));
    await fill(field('目标助理'), 'beta');
    await fill(field('任务标题'), '  Check renderer  ');
    await fill(field('完成标准 (Done Means)'), 'Run the suite');
    await fill(field('工作区路径'), '/other/project');
    await fill(field('模型'), 'model-override');
    await fill(field('思考强度'), 'high'); await fill(field('速度档'), 'priority'); await fill(field('Harness 预设'), 'verify');
    await fill(field('会话复用策略'), 'reuse');
    expect(wire).toHaveBeenCalledWith('flint_super_agent_list_sessions', { request: { assistantId: 'beta', limit: 100 } }, expect.objectContaining({ idempotent: true }));
    expect(button('确认派发').disabled).toBe(true);
    await fill(field('历史会话'), 'beta-session');
    await fill(field('禁止路径（优先，每行一条）'), 'private/\nconfig/');
    // An arriving profile refresh must not change the selected owner or target session.
    await act(async () => { await useOrchestrationStore.getState().refreshSuperAgent(); });
    expect(field('目标助理').value).toBe('beta'); expect(field('历史会话').value).toBe('beta-session');
    await click(button('确认派发'));
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ callerTier: 'chief', leadAssistantId: 'beta', title: 'Check renderer',
      doneMeans: 'Run the suite', workspacePath: '/other/project', dependsOnMissionIds: ['upstream'], forbiddenPaths: ['private/', 'config/'],
      sessionPolicy: 'reuse', targetSessionId: 'beta-session', modelId: 'model-override', reasoningEffort: 'high', fastMode: true, serviceTier: 'priority', presetId: 'verify' });
    expect(orders[0]!.projectWorkspaceId).toBeUndefined();
    expect(wire).toHaveBeenCalledWith('flint_super_agent_dispatch_mission', expect.anything(), expect.objectContaining({ idempotent: false }));
    await click(button('重试派单'));
    expect(orders).toEqual([orders[0], orders[0]]);
  });

  it('never displays a late session list from a different assistant or sends an old id under new-session policy', async () => {
    const first = deferred<unknown>(), submit = vi.fn().mockResolvedValue(undefined);
    backend({ flint_super_agent_list_sessions: r => r.assistantId === 'alpha' ? first.promise : session('beta') });
    await ui.render(<QuickDispatchDialog open profiles={[profile('alpha'), profile('beta')]} missions={[]} seed={{ title: 'Work' }}
      onSubmit={submit} onOpenChange={() => {}} />);
    await fill(field('会话复用策略'), 'reuse');
    await fill(field('目标助理'), 'beta'); await fill(field('历史会话'), 'beta-session');
    await act(async () => first.resolve(session('alpha')));
    expect(field('历史会话').textContent).not.toContain('alpha history');
    await fill(field('会话复用策略'), 'new'); await click(button('确认派发'));
    const order = submit.mock.calls[0]![0];
    expect(order).toMatchObject({ leadAssistantId: 'beta', sessionPolicy: 'new' });
    for (const key of ['targetSessionId', 'reasoningEffort', 'fastMode', 'serviceTier', 'modelId', 'presetId']) expect(order).not.toHaveProperty(key);
  });

  it('reads full bound-turn telemetry, refreshes from a daemon update, and interrupts only the exact turn', async () => {
    let stale = true;
    const events = new Map<string, (payload: Row) => void>();
    vi.spyOn(daemonSdk.events, 'listen').mockImplementation(<T,>(name: string, cb: (payload: T) => void) => {
      events.set(name, payload => cb(payload as T)); return () => { events.delete(name); };
    });
    const { data, wire } = backend({ interrupt_dialog_turn: r => ({ status: stale ? 'stale_turn' : 'cancelled', dialogTurnId: r.dialogTurnId }) });
    data.delegations.push({ missionId: 'upstream', delegationId: 'dlg', targetAssistantId: 'alpha', sessionId: 'receiving', turnId: 'turn-1',
      status: 'running', engine: 'code', lastReport: 'Unabridged report from owner',
      progress: { phase: 'tool', roundIndex: 4, inputTokens: 400, cachedTokens: 120, contextTokens: 1300, lastToolName: 'Read' } });
    await ui.render(center); await tab('live');
    expect(ui.query('[role="tabpanel"][id$="live"]').textContent).toContain('第 4 轮');
    expect(document.body.textContent).toContain('Preview report');
    await click(ui.query('ol button')); const inspector = ui.query('[data-testid="mission-inspector"]');
    for (const v of ['Unabridged report from owner', '缓存命中30%', '输入 Token400', '上下文 Token1300', '最近工具Read']) expect(inspector.textContent).toContain(v);
    data.delegations[0]!.progress = { roundIndex: 5, contextTokens: 1400, lastToolName: 'Grep' };
    await act(async () => { events.get('flint://super-agent-updated')!({ missionId: 'upstream', delegationId: 'dlg' }); });
    expect(inspector.textContent).toContain('轮次5'); expect(inspector.textContent).toContain('缓存命中未上报');
    expect(inspector.textContent).not.toContain('30%');
    await click(button('暂停当前回合', inspector));
    expect(inspector.textContent).toContain('未中断其他回合');
    expect(wire).toHaveBeenCalledWith('interrupt_dialog_turn', { sessionId: 'receiving', dialogTurnId: 'turn-1' }, expect.objectContaining({ idempotent: false }));
    expect(wire.mock.calls.some(([c]) => c === 'cancel_session' || c === 'flint_super_agent_cancel_mission')).toBe(false);
    stale = false; await tab('control'); await click(button('暂停当前回合'));
    expect(wire.mock.calls.filter(([c]) => c === 'interrupt_dialog_turn')).toHaveLength(2);
  });

  it('uses a session query on the selected owner, shows a custom preset and preserves explicit fastMode=false', async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const { wire } = backend();
    await ui.render(<QuickDispatchDialog open profiles={[profile('beta')]} missions={[]} seed={{ title: 'Existing settings',
      presetId: 'custom-preset', serviceTier: 'priority', fastMode: false, sessionPolicy: 'reuse' }} onSubmit={submit} onOpenChange={() => {}} />);
    expect(field('Harness 预设').value).toBe('custom-preset');
    await fill(field('会话关键词'), ' release '); await click(button('查询会话'));
    expect(wire).toHaveBeenCalledWith('flint_super_agent_list_sessions', { request: { assistantId: 'beta', query: 'release', limit: 100 } },
      expect.objectContaining({ idempotent: true }));
    await fill(field('历史会话'), 'beta-session'); await click(button('确认派发'));
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ serviceTier: 'priority', fastMode: false, presetId: 'custom-preset' }));
  });

  it('does not drop an invalidated dependency or silently substitute a missing dispatch target', async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    backend();
    const m = { missionId: 'upstream', title: 'gate', status: 'failed' as const, kind: 'solo' as const, summary: '',
      leadAssistantId: 'alpha', dependsOnMissionIds: [], artifacts: [] };
    await ui.render(<QuickDispatchDialog open profiles={[profile('beta')]} missions={[m]} seed={{ title: 'Work', leadAssistantId: 'gone', dependsOnMissionIds: ['upstream'] }}
      onSubmit={submit} onOpenChange={() => {}} />);
    expect(button('确认派发').disabled).toBe(true);
    await fill(field('目标助理'), 'beta');
    expect(button('确认派发').disabled).toBe(true); expect(document.body.textContent).toContain('请先移除该依赖');
    expect(submit).not.toHaveBeenCalled();
  });

  it('resumes a current interrupted worker by id, not a superseded attempt or a new delegation', async () => {
    const { data, wire } = backend({ flint_super_agent_resume_worker: () => ({ id: 'w-next', status: 'queued', missionId: 'upstream' }) });
    data.missions[0]!.status = 'interrupted';
    data.workers.push({ missionId: 'upstream', id: 'w-old', status: 'interrupted', supersededBy: 'w' },
      { missionId: 'upstream', id: 'w', status: 'interrupted', title: 'Runner' });
    await ui.render(center); await click(ui.query('[data-dag-node="upstream"]'));
    await click(button('重试子任务'));
    expect(wire).toHaveBeenCalledWith('flint_super_agent_resume_worker', { request: { workerId: 'w' } }, expect.objectContaining({ idempotent: false }));
    expect(wire.mock.calls.some(([c]) => c === 'flint_super_agent_dispatch_mission')).toBe(false);
  });

  it('does not silently redispatch an archived delegation without its original grants', async () => {
    const { data, wire } = backend();
    data.missions[0]!.status = 'failed'; await ui.render(center);
    await click(ui.query('[data-dag-node="upstream"]')); await click(button('核对后重派'));
    expect(field('补充上下文').value).toBe('Full upstream'); expect(button('确认派发').disabled).toBe(true);
    expect(wire.mock.calls.some(([cmd]) => cmd === 'flint_super_agent_dispatch_mission')).toBe(false);
  });

  it('batch-dismisses in one host call, keeps unresolved approvals visible, and cancels an interrupted mission by id', async () => {
    let conflict = true;
    const { data, wire } = backend({
      flint_super_agent_dismiss_alert: () => { data.activeAlerts = []; return { updated: true, dismissedCount: 2 }; },
      flint_super_agent_resolve_approvals: r => {
        if (conflict) return { results: [{ approvalId: 'apr', status: 'needs_review', message: 'Review conflict' }] };
        data.pendingApprovals = []; return { results: [{ approvalId: 'apr', status: r.decision === 'approve' ? 'approved' : 'rejected' }] };
      },
      flint_super_agent_cancel_mission: () => { data.missions[0]!.status = 'cancelled'; return { cancelledMissionIds: ['upstream'] }; },
    });
    data.missions[0]!.status = 'interrupted';
    data.pendingApprovals.push({ id: 'apr', title: 'Review', kind: 'escalation', status: 'needs_review' });
    for (const id of ['a1', 'a2']) data.activeAlerts.push({ id, status: 'active', title: 'Alert ' + id, severity: 'critical' });
    await ui.render(center); await tab('control'); await click(button('一键消除全部告警'));
    expect(wire.mock.calls.filter(([c]) => c === 'flint_super_agent_dismiss_alert')).toEqual([
      ['flint_super_agent_dismiss_alert', { request: { dismissAll: true } }, expect.objectContaining({ idempotent: false })],
    ]);
    expect(document.querySelector('[data-testid="proactive-alerts-bar"]')).toBeNull();
    await click(button('批准')); expect(ui.query('[data-testid="unified-approval-bar"]').textContent).toContain('Review conflict');
    conflict = false; await click(button('批准'));
    expect(document.querySelector('[data-testid="unified-approval-bar"]')).toBeNull();
    await click(button('取消中断任务'));
    expect(wire).toHaveBeenCalledWith('flint_super_agent_cancel_mission', { request: { missionId: 'upstream' } }, expect.objectContaining({ idempotent: false }));
  });

  it('persists blueprint edges without dropping readonly, explicit false, project or session settings; refuses a cycle', async () => {
    let saved: Row | undefined;
    const { data, wire } = backend({ flint_super_agent_upsert_workflow_draft: r => {
      saved = { ...r, status: 'draft' }; data.workflowDrafts = [saved]; return saved;
    } });
    const b = { ...step('B'), readonly: true, workspacePath: '/other/root', modelId: 'p', fastMode: false, sessionPolicy: 'reuse', targetSessionId: 'existing' };
    data.workflowDrafts.push({ id: 'blue', title: 'Release', status: 'draft', source: 'chief', projectWorkspaceId: 'other', steps: [step('A'), b] });
    await ui.render(center); await click(button('Release (2 步)'));
    await click(button('从此步骤连线：A')); await click(button('设为下游：B'));
    expect(saved).toMatchObject({ id: 'blue', projectWorkspaceId: 'other', source: 'chief', steps: [step('A'), { ...b, dependsOnStepIds: ['A'] }] });
    expect(ui.query('[data-edge="A->B"]')).toBeTruthy();
    await click(button('从此步骤连线：B')); await click(button('设为下游：A'));
    expect(document.body.textContent).toContain('循环依赖');
    expect(wire.mock.calls.filter(([c]) => c === 'flint_super_agent_upsert_workflow_draft')).toHaveLength(1);
    await click(ui.query('[data-dag-node="B"]')); await click(button('移除依赖 A → B'));
    expect(saved).toMatchObject({ steps: [step('A'), b] });
    expect(document.querySelector('[data-edge="A->B"]')).toBeNull();
  });

  it('creates a blueprint and appends a real step without launching any mission', async () => {
    const { data, wire } = backend({ flint_super_agent_upsert_workflow_draft: r => {
      const saved = { ...r, id: 'blue', status: 'draft' }; data.workflowDrafts = [saved]; return saved;
    } });
    await ui.render(center); await click(button('新建蓝图'));
    await fill(field('蓝图名称'), 'Handoff'); await fill(field('步骤标题'), 'Draft'); await click(button('保存步骤'));
    expect(ui.query('[data-testid="mission-dag-canvas"]').textContent).toContain('蓝图：Handoff');
    await click(button('添加步骤')); await fill(field('步骤标题'), 'Check'); await click(button('保存步骤'));
    expect(data.workflowDrafts[0]).toMatchObject({ projectWorkspaceId: 'project', workspacePath: '/project',
      steps: [expect.objectContaining({ title: 'Draft' }), expect.objectContaining({ title: 'Check' })] });
    expect(wire.mock.calls.some(([cmd]) => cmd.includes('launch') || cmd.includes('dispatch'))).toBe(false);
  });

  it('reads registered deliveries including archive on request; never opens guessed workspaces or executable URLs', async () => {
    const preview = vi.fn();
    const { data, wire } = backend({ flint_super_agent_list_missions: () => [
      { ...mission('older'), workspacePath: '/elsewhere', artifacts: [{ title: 'Other', path: 'out.txt', url: 'javascript:bad()' }] },
    ] });
    data.missions[0]!.artifacts = [{ title: 'Current file', path: 'report.txt' }, { title: 'Site', url: 'https://localhost:5500/' }];
    await ui.render(<SuperAgentScene sessionId={null} workspaceId="p" workspacePath="/project" onOpenPreview={preview} />);
    await tab('artifacts'); await click(button('Current file'));
    expect(preview).toHaveBeenCalledWith({ kind: 'file-preview', workspaceId: 'p', path: 'report.txt' });
    await click(button('包含历史任务'));
    expect(wire).toHaveBeenCalledWith('flint_super_agent_list_missions', { request: { includeTerminal: true } }, expect.objectContaining({ idempotent: true }));
    expect(button('Other').disabled).toBe(true);
    expect(document.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(document.querySelector('a[href="https://localhost:5500/"]')?.getAttribute('rel')).toContain('noopener');
  });
});

describe('Chief query and telemetry contracts', () => {
  const ui = harness();
  it('uses the timeline and actual Chief search; a slow older search cannot replace the latest results', async () => {
    const old = deferred<unknown>();
    const wire = rpcStub((cmd, r) => {
      if (cmd === 'flint_super_agent_list_timeline') return [{ id: 't1', title: 'Earlier decision' }];
      if (cmd === 'flint_super_agent_chief_search') return r.query === 'first' ? old.promise :
        { hits: [{ entry: { id: 't2', title: 'Newest hit', summary: 'Full evidence' }, matchedBy: 'keyword', score: 0.75 }], degraded: 'FTS only' };
      throw new Error(cmd);
    });
    await ui.render(<ChiefSearchPane revision={1} />);
    expect(document.body.textContent).toContain('Earlier decision');
    const input = ui.query<HTMLInputElement>('input[aria-label="Chief 检索关键词"]');
    await fill(input, 'first'); await click(button('检索'));
    await fill(input, 'second'); await click(ui.query('[role="checkbox"]')); await click(button('检索'));
    expect(document.body.textContent).toContain('Newest hit'); expect(document.body.textContent).toContain('FTS only');
    await act(async () => old.resolve({ hits: [{ entry: { id: 'old', title: 'Stale hit' } }] }));
    expect(document.body.textContent).not.toContain('Stale hit');
    expect(wire).toHaveBeenCalledWith('flint_super_agent_chief_search', { request: { query: 'second', includeSuperseded: true, limit: 40 } }, expect.objectContaining({ idempotent: true }));
    await click(button('返回时间线')); expect(document.body.textContent).toContain('Earlier decision');
  });

  it('offers canonical ids for installed assistants without telemetry, not removed or remote workspaces', () => {
    const unknown = profile('removed');
    expect(dispatchTargets([
      { id: 'ws', assistantId: 'actual', rootPath: '/assistants/new', name: 'New L1', kind: 'assistant' },
      { id: 'ssh', rootPath: '/remote', name: 'Other', kind: 'remote' },
    ], true, [unknown])).toEqual([{ assistantId: 'actual', displayName: 'New L1', modelId: undefined, status: undefined }]);
    expect(dispatchTargets([], true, [unknown])).toEqual([]);
  });

  it('distinguishes missing tokens, observed zero hits, invalid usage and ACP context occupancy', () => {
    expect(cacheHit(readDelegation({ progress: { inputTokens: 0, cachedTokens: 0 } }))).toBeUndefined();
    expect(cacheHit(readDelegation({ progress: { contextTokens: 200 } }))).toBeUndefined();
    expect(cacheHit(readDelegation({ progress: { inputTokens: 5, cachedTokens: 10 } }))).toBeUndefined();
    expect(cacheHit(readDelegation({ progress: { inputTokens: 10, cachedTokens: 0 } }))).toBe('0%');
  });
});
