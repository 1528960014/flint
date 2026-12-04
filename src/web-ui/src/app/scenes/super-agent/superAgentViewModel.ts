import type {
  ApprovalItem,
  AssistantProfileCard,
  DelegationRecord,
  MissionRecord,
  SuperAgentOverview,
  WorkerRunRecord,
} from '@/core/super-agent';

export interface AssistantViewItem {
  id: string;
  name: string;
  /** Non-empty when multiple assistants share the same display name. */
  disambig: string;
  displayLabel: string;
  engine: string;
  engineLabel: string;
  color: string;
  workspaceId?: string;
  workspacePath?: string;
  specialty: string;
  status: 'running' | 'warn' | 'idle';
  activeCount: number;
  pendingApprovalCount: number;
  currentTask: string;
  profile?: AssistantProfileCard;
}

export type LiveTarget =
  | { type: 'assistant'; assistantId: string }
  | { type: 'mission'; missionId: string }
  | { type: 'worker'; workerId: string };

export type RightOpsTab = 'board' | 'alerts' | 'memory';
export type MissionFilter = 'all' | 'running' | 'approval' | 'done';

export interface QuoteDraft {
  id: number;
  label: string;
  text: string;
}

const AVATAR_PALETTE = [
  '#2563eb',
  '#059669',
  '#7c3aed',
  '#ea580c',
  '#0284c7',
  '#0d9488',
  '#db2777',
  '#4f46e5',
];

const CHIEF_SESSION_STORAGE_PREFIX = 'flint.superAgent.chiefSession.v2.';
const SPLIT_RATIO_STORAGE_KEY = 'flint.superAgent.splitRatio.v2';

export function colorForAssistant(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

export function shortEngineBadge(engine?: string | null): string {
  const raw = (engine ?? '').trim();
  if (!raw || raw === 'Standard' || raw === 'builtin') return 'Standard';
  if (raw === 'acp:antigravity' || raw === 'antigravity') return 'Antigravity';
  if (raw === 'acp:claude-code' || raw === 'claude-code') return 'Claude Code';
  if (raw === 'acp:codex' || raw === 'codex') return 'Codex';
  if (raw === 'acp:omp' || raw === 'omp') return 'OMP';
  if (raw === 'acp:opencode' || raw === 'opencode') return 'OpenCode';
  if (raw === 'readonly') return 'Readonly';
  return raw.replace(/^acp:/, '');
}

export function isActiveWorkerStatus(status: WorkerRunRecord['status']): boolean {
  return status === 'queued' || status === 'starting' || status === 'running' || status === 'waiting';
}

export function isActiveDelegationStatus(status: DelegationRecord['status']): boolean {
  return status === 'starting' || status === 'running' || status === 'waiting';
}

export function matchesAssistantId(
  candidateId: string | null | undefined,
  assistant: Pick<AssistantViewItem, 'id' | 'workspaceId'>,
): boolean {
  if (!candidateId) return false;
  return candidateId === assistant.id || (assistant.workspaceId !== undefined && candidateId === assistant.workspaceId);
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  if (sameDay) {
    return d.toTimeString().slice(0, 5);
  }
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (
    d.getFullYear() === yesterday.getFullYear()
    && d.getMonth() === yesterday.getMonth()
    && d.getDate() === yesterday.getDate()
  ) {
    return '昨天';
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function deriveMissionEffectiveStatus(
  mission: MissionRecord,
  workers: WorkerRunRecord[],
  delegation: DelegationRecord | undefined,
  approvals: ApprovalItem[],
): MissionRecord['status'] {
  const hasPendingApproval = approvals.some(
    (a) => a.missionId === mission.id && (a.status === 'pending' || a.status === 'needs_review'),
  );
  if (hasPendingApproval) return 'needs_approval';
  if (delegation) {
    if (delegation.status === 'running' || delegation.status === 'starting' || delegation.status === 'waiting') {
      return 'running';
    }
    if (delegation.status === 'completed') return 'completed';
    if (delegation.status === 'failed') return 'failed';
    if (delegation.status === 'interrupted') return 'interrupted';
    if (delegation.status === 'cancelled') return 'cancelled';
  }
  const liveWorkers = workers.filter((w) => w.missionId === mission.id && !w.supersededBy);
  if (liveWorkers.length > 0) {
    if (liveWorkers.some((w) => isActiveWorkerStatus(w.status))) return 'running';
    if (liveWorkers.some((w) => w.status === 'ready_for_approval')) return 'needs_approval';
    if (liveWorkers.some((w) => w.status === 'interrupted')) return 'interrupted';
    if (liveWorkers.every((w) => w.status === 'failed' || w.status === 'stopped')) return 'failed';
    if (liveWorkers.every((w) => w.status === 'completed' || w.status === 'merged')) return 'completed';
  }
  return mission.status;
}

export function humanizeMissionSummary(
  mission: MissionRecord,
  workers: WorkerRunRecord[],
  delegation: DelegationRecord | undefined,
): string {
  const report = delegation?.lastReport?.trim();
  if (report && report !== 'Worker turn completed') return report;

  const latestWorker = workers.find((w) => w.missionId === mission.id && !w.supersededBy);
  const handoffSummary = latestWorker?.handoff?.summary?.trim();
  if (handoffSummary && handoffSummary !== 'Worker turn completed') return handoffSummary;

  const missionSummary = mission.summary?.trim();
  if (missionSummary && missionSummary !== mission.title.trim()) return missionSummary;

  if (latestWorker) {
    if (latestWorker.status === 'completed' || latestWorker.status === 'merged') {
      return '执行已完成，点击「看现场」查看完整输出。';
    }
    if (latestWorker.status === 'failed') {
      return '该任务执行中断或失败，可点「看现场」查看详情或重试。';
    }
    if (isActiveWorkerStatus(latestWorker.status)) {
      return '正在后台推进中，点击「看现场」可实时查看或插话。';
    }
  }
  return '点击「看现场」查看执行详情或继续推进。';
}

export function loadPersistedChiefSessionId(surfaceId: string): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(`${CHIEF_SESSION_STORAGE_PREFIX}${surfaceId}`);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function savePersistedChiefSessionId(surfaceId: string, sessionId: string | null): void {
  try {
    if (typeof window === 'undefined') return;
    const key = `${CHIEF_SESSION_STORAGE_PREFIX}${surfaceId}`;
    if (!sessionId) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, sessionId);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function loadSplitRatio(): number {
  try {
    if (typeof window === 'undefined') return 58;
    const raw = Number(window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEY));
    if (Number.isFinite(raw) && raw >= 35 && raw <= 72) return raw;
  } catch {
    // ignore
  }
  return 58;
}

export function saveSplitRatio(ratio: number): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, String(Math.round(ratio * 10) / 10));
  } catch {
    // ignore
  }
}

export function buildChiefFirstTurnPrompt(params: {
  chiefDisplayName: string;
  overview: SuperAgentOverview | null;
  assistants: AssistantViewItem[];
  userText: string;
}): string {
  const { chiefDisplayName, overview, assistants, userText } = params;
  const roster = assistants.length
    ? assistants
      .map((a) => `- ${a.displayLabel} (id=${a.id}, engine=${a.engineLabel}, status=${a.status}${a.specialty ? `, 擅长=${a.specialty}` : ''})`)
      .join('\n')
    : '- 暂无已注册助理';

  const runningCount = overview
    ? overview.workers.filter((w) => isActiveWorkerStatus(w.status)).length
      + (overview.delegations?.filter((d) => isActiveDelegationStatus(d.status)).length ?? 0)
    : 0;
  const pendingApprovals = overview?.pendingApprovals.filter((a) => a.status === 'pending').length ?? 0;
  const activeAlerts = overview?.activeAlerts.filter((a) => a.status === 'active').length ?? 0;

  return [
    `[Super Agent 全局上下文 | 身份：${chiefDisplayName}]`,
    `当前态势：总任务 ${overview?.missions.length ?? 0}，运行中 ${runningCount}，待拍板 ${pendingApprovals}，活跃提醒 ${activeAlerts}。`,
    `可用助理团队：\n${roster}`,
    `说明：你可以直接回答用户问题，也可以在需要跨助理分派、巡检或检索全局记忆时直接调用 super_agent_* 工具（如 super_agent_dispatch / super_agent_patrol / super_agent_chief_search）。请回复简洁清晰、避免内部术语。`,
    ``,
    userText,
  ].join('\n');
}
