// Scene-local extensions of the public SDK. Standard mutations still go through
// superAgentDomain and its acknowledgement checks; no component reaches into a host bridge.
import { daemonSdk, type DispatchMissionRequest } from '@/daemon-sdk';
import type { MissionNodeView, MissionStatus, WorkerNodeView } from '@/domains/stores/orchestrationStore';

export interface DispatchOrder extends DispatchMissionRequest {
  targetSessionId?: string;
  modelId?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  fastMode?: boolean;
  presetId?: string;
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  templateIds?: string[];
}
export type DispatchSeed = Partial<DispatchOrder> & { reviewScope?: boolean };
export type Row = Record<string, unknown>;
export const record = (x: unknown): Row => x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Row : {};
export const str = (x: unknown) => typeof x === 'string' ? x : undefined;
const usage = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : undefined;
export const strings = (x: unknown) => Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : [];
export function rows(x: unknown, name: string): Row[] {
  if (!Array.isArray(x)) throw new Error('宿主未返回' + name);
  return x.map(record);
}
export function readCommand<T>(name: string, request: Row, signal?: AbortSignal) {
  return daemonSdk.rpc.invoke<T>(name, { request }, { idempotent: true, signal });
}
export function writeCommand<T>(name: string, request: Row) {
  return daemonSdk.rpc.invoke<T>(name, { request }, { idempotent: false, timeoutTier: 'heavy' });
}

export async function listAssistantSessions(assistantId: string, signal: AbortSignal, query = '') {
  const result = record(await readCommand('flint_super_agent_list_sessions', { assistantId, limit: 100, ...(query.trim() ? { query: query.trim() } : {}) }, signal));
  if (result.assistantId !== assistantId) throw new Error('历史会话不属于当前助理');
  return rows(result.sessions, '历史会话列表')
    .filter(r => r.assistantId === assistantId && r.status !== 'archived' && str(r.sessionId))
    .map(r => ({ id: String(r.sessionId), title: str(r.title) || String(r.sessionId), model: str(r.modelName) }));
}

export function readDelegation(r: Row) {
  const p = record(r.progress);
  return {
    id: str(r.delegationId) ?? '', missionId: str(r.missionId) ?? '', assistant: str(r.targetAssistantId),
    sessionId: str(r.sessionId), turnId: str(r.turnId), workspaceId: str(r.projectWorkspaceId), targetWorkspaceId: str(r.targetWorkspaceId),
    status: str(r.status), report: str(r.lastReport), engine: str(r.engine), reused: r.reusedSession === true,
    reasoningEffort: str(r.reasoningEffort), serviceTier: str(r.serviceTier), presetId: str(r.presetId),
    fastMode: typeof r.fastMode === 'boolean' ? r.fastMode : undefined,
    round: usage(p.roundIndex), input: usage(p.inputTokens), cached: usage(p.cachedTokens),
    context: usage(p.contextTokens), tool: str(p.lastToolName), phase: str(p.phase),
  };
}
export type Delegation = ReturnType<typeof readDelegation>;
export const canInterrupt = (d: Delegation) =>
  Boolean(d.sessionId && d.turnId && ['running', 'waiting', 'starting'].includes(d.status ?? ''));
export function cacheHit(d: Pick<Delegation, 'input' | 'cached'>): string | undefined {
  if (d.input === undefined || d.cached === undefined || d.input <= 0 || d.cached > d.input) return;
  return Math.round(1000 * d.cached / d.input) / 10 + '%';
}
export async function interrupt(d: Delegation) {
  if (!canInterrupt(d)) throw new Error('此委派没有可中断的已绑定回合');
  const ack = await daemonSdk.chat.interruptTurn(d.sessionId!, d.turnId!);
  if (ack?.dialogTurnId !== d.turnId || ack.status !== 'cancelled') throw new Error('此回合已结束或被替换，未中断其他回合');
}

export async function liveDelegations(signal: AbortSignal) {
  const overview = await daemonSdk.superAgent.getOverview(signal);
  if (!overview.delegations) throw new Error('当前宿主未提供委派实时状态');
  return overview.delegations.map(readDelegation).filter(d => d.id && d.missionId);
}

export interface DetailWorker extends WorkerNodeView { resumable: boolean; report?: string }
export interface MissionDetail { mission: MissionNodeView; workers: DetailWorker[]; delegations: Delegation[] }

export async function readMissionDetail(missionId: string, signal: AbortSignal): Promise<MissionDetail> {
  const result = record(await readCommand('flint_super_agent_overview', { missionId }, signal));
  if (record(result.historyTotals).recentTerminalWindow != null) throw new Error('宿主仅返回了摘要，无法读取完整委派记录');
  const m = rows(result.missions, '任务详情').find(r => (r.id ?? r.missionId) === missionId);
  if (!m || !str(m.title) || !str(m.status) || !str(m.leadAssistantId)) throw new Error('找不到所选任务的完整记录');
  const approvals = Array.isArray(result.pendingApprovals) ? result.pendingApprovals.map(record) : [];
  return {
    mission: {
      missionId, title: String(m.title), status: m.status as MissionStatus, summary: str(m.summary) ?? '',
      leadAssistantId: String(m.leadAssistantId), kind: m.kind === 'squad' ? 'squad' : 'solo',
      workspacePath: str(m.workspacePath), dependsOnMissionIds: strings(m.dependsOnMissionIds),
      artifacts: (Array.isArray(m.artifacts) ? m.artifacts.map(record) : []).map(a => ({
        title: str(a.title) || str(a.path) || '产物', path: str(a.path), url: str(a.url), summary: str(a.summary),
      })),
    },
    workers: rows(result.workers, '子任务记录').filter(w => w.missionId === missionId && !w.supersededBy)
      .map(w => {
        const workerId = str(w.id ?? w.workerId) ?? '';
        const escalated = approvals.some(a => a.workerId === workerId && a.kind === 'escalation' && a.status === 'pending');
        return { workerId, missionId, title: str(w.title) || workerId, status: str(w.status) ?? '',
          resumable: !!workerId && m.status !== 'cancelled' && (w.status === 'interrupted' || (escalated && (w.status === 'failed' || w.status === 'stopped'))),
          report: str(record(w.handoff).summary),
        };
      }),
    delegations: rows(result.delegations ?? [], '委派记录').filter(d => d.missionId === missionId).map(readDelegation),
  };
}

export async function resumeWorker(worker: DetailWorker) {
  if (!worker.resumable) throw new Error('此子任务没有可恢复的执行记录');
  const next = record(await writeCommand('flint_super_agent_resume_worker', { workerId: worker.workerId }));
  if (!str(next.id) || next.id === worker.workerId || next.missionId !== worker.missionId || next.status !== 'queued') {
    throw new Error('宿主未确认子任务重试');
  }
}

export async function dismissAllAlerts() {
  const ack = record(await writeCommand('flint_super_agent_dismiss_alert', { dismissAll: true }));
  // A concurrent patrol may already have cleared the queue.
  if (ack.updated !== true && !(ack.updated === false && ack.activeAlertCount === 0)) throw new Error('宿主未确认批量消除告警');
}
