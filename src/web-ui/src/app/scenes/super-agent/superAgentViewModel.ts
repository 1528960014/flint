import type {
  ApprovalItem,
  AssistantProfileCard,
  DelegationActiveJobView,
  DelegationRecord,
  MissionRecord,
  ProactiveAlert,
  SuperAgentOverview,
  WorkerRunRecord,
} from '@/core/super-agent';

/** Keep inline background-job tails short even before CSS ellipsis kicks in. */
const BG_JOB_TAIL_MAX_CHARS = 120;

/** First line only, hard-clamped: the host already clamps to 240 chars, this is
 * the extra inline budget so compact nodes never blow up. */
export function clampBgJobTail(raw: string | null | undefined): string {
  const firstLine = (raw ?? '').split('\n', 1)[0] ?? '';
  return firstLine.length > BG_JOB_TAIL_MAX_CHARS ? `${firstLine.slice(0, BG_JOB_TAIL_MAX_CHARS)}…` : firstLine;
}

/** Compact human duration for silent badges: 45s / 3m / 2h5m. */
export function formatSilentDuration(secs: number | null | undefined): string {
  const total = Math.max(0, Math.floor(secs ?? 0));
  if (!Number.isFinite(total)) return '0s';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return m > 0 ? `${h}h${m}m` : `${h}h`;
  if (m > 0) return m < 10 && s > 0 ? `${m}m${s}s` : `${m}m`;
  return `${s}s`;
}

/** The most actionable job wins: a running one, else the latest failure.
 * Healthy terminal jobs stay hidden from the compact line. */
export function pickActiveBgJob(
  jobs?: readonly DelegationActiveJobView[] | null,
): DelegationActiveJobView | undefined {
  if (!jobs?.length) return undefined;
  const running = jobs.find((job) => job.status?.toLowerCase() === 'running');
  if (running) return running;
  return jobs.find((job) => job.status?.toLowerCase() === 'failed');
}

export interface BgJobAlertMeta {
  action: 'inspect_bg_job' | 'inspect_bg_job_failures';
  delegationId?: string;
  jobTitle?: string;
  silentSecs?: number;
  cwdMismatchHint?: string;
  consecutiveFailures?: number;
}

/** Parses the Lane 1 `stalled_bg_job` draftAction payload; null for other kinds. */
export function bgJobAlertMeta(alert: ProactiveAlert): BgJobAlertMeta | null {
  const action = alert.draftAction;
  if (!action || typeof action !== 'object' || Array.isArray(action)) return null;
  const kind = (action as Record<string, unknown>).action;
  if (kind !== 'inspect_bg_job' && kind !== 'inspect_bg_job_failures') return null;
  const a = action as Record<string, unknown>;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
  const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  return {
    action: kind,
    delegationId: str(a.delegationId),
    jobTitle: str(a.jobTitle),
    silentSecs: num(a.silentSecs),
    cwdMismatchHint: str(a.cwdMismatchHint),
    consecutiveFailures: num(a.consecutiveFailures),
  };
}

export interface AssistantViewItem {
  id: string;
  name: string;
  /** Non-empty when multiple assistants share the same display name. */
  disambig: string;
  displayLabel: string;
  engine: string;
  engineLabel: string;
  color: string;
  avatarPresetId?: string;
  avatarEmoji?: string;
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

export type RightOpsTab = 'board' | 'preview' | 'alerts' | 'memory';
export type MissionFilter = 'all' | 'running' | 'approval' | 'done' | 'failed';

export interface QuoteDraft {
  id: number;
  label: string;
  text: string;
}

const AVATAR_PALETTE = [
  'var(--openbitfun-color-identity-project-blue)',
  'var(--openbitfun-color-identity-project-green)',
  'var(--openbitfun-color-identity-project-purple)',
  'var(--openbitfun-color-identity-project-orange)',
  'var(--openbitfun-color-identity-project-cyan)',
  'var(--openbitfun-color-identity-project-yellow)',
  'var(--openbitfun-color-identity-project-pink)',
  'var(--openbitfun-color-identity-project-red)',
];

const CHIEF_SESSION_STORAGE_PREFIX = 'flint.superAgent.chiefSession.v2.';
const SPLIT_RATIO_STORAGE_KEY = 'flint.superAgent.splitRatio.v2';
const HIDDEN_MISSIONS_STORAGE_PREFIX = 'flint.superAgent.hiddenMissions.v1.';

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
  if (raw === 'freehand' || raw === 'acp:freehand') return 'Freehand';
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
  assistant: Pick<AssistantViewItem, 'id' | 'workspaceId'> & { name?: string },
): boolean {
  if (!candidateId) return false;
  const trimmed = candidateId.trim();
  if (!trimmed) return false;
  if (trimmed === assistant.id) return true;
  if (assistant.workspaceId !== undefined && trimmed === assistant.workspaceId) return true;
  if (assistant.name && trimmed.toLowerCase() === assistant.name.trim().toLowerCase()) return true;
  return false;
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
    if (delegation.status === 'queued') return 'planned';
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

export function stripMarkdownSummary(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/(\*\*|__|\*|_|~~|`)/g, '')
    .replace(/^[ \t]*[-*+][ \t]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function humanizeMissionSummary(
  mission: MissionRecord,
  workers: WorkerRunRecord[],
  delegation: DelegationRecord | undefined,
): string {
  const report = delegation?.lastReport?.trim();
  if (report && report !== 'Worker turn completed') {
    if (report === 'Delegation requires a registered project workspace') {
      return '此前因未绑定项目工作区而失败，现已支持直接重派。';
    }
    if (report === 'Worker turn cancelled' || report === 'Mission cancelled') {
      return '任务已中止，可随时重新派发。';
    }
    if (report === 'Host exited before the receiving turn settled') {
      return '客户端上次退出前该任务尚未完成，可直接重试或关闭归档。';
    }
    return stripMarkdownSummary(report) || report;
  }

  const latestWorker = workers.find((w) => w.missionId === mission.id && !w.supersededBy);
  const handoffSummary = latestWorker?.handoff?.summary?.trim();
  if (handoffSummary && handoffSummary !== 'Worker turn completed') {
    return stripMarkdownSummary(handoffSummary) || handoffSummary;
  }

  const missionSummary = mission.summary?.trim();
  if (missionSummary && missionSummary !== mission.title.trim()) {
    return stripMarkdownSummary(missionSummary) || missionSummary;
  }

  if (delegation) {
    if (delegation.status === 'queued') {
      return '等待前置任务完成后自动接力启动。';
    }
    if (delegation.status === 'completed') {
      return '执行已完成，点击「看现场」查看完整输出。';
    }
    if (isActiveDelegationStatus(delegation.status)) {
      return '正在目标助理会话中推进，点击「看现场」可实时查看或插话。';
    }
    if (delegation.status === 'interrupted') {
      return '任务因客户端退出中断，可直接重试或关闭归档。';
    }
    if (delegation.status === 'failed') {
      return '委派启动或执行失败，点击「重试」或「看现场」排查。';
    }
  }

  if (latestWorker) {
    if (latestWorker.status === 'completed' || latestWorker.status === 'merged') {
      return '执行已完成，点击「看现场」查看完整输出。';
    }
    if (latestWorker.status === 'interrupted') {
      return '后台子任务因客户端退出中断，可直接恢复执行或关闭归档。';
    }
    if (latestWorker.status === 'failed') {
      return '该任务执行中断或失败，可点「看现场」查看详情或重试。';
    }
    if (isActiveWorkerStatus(latestWorker.status)) {
      return '正在后台推进中，点击「看现场」可实时查看或插话。';
    }
  }
  if (mission.status === 'interrupted') {
    return '任务因客户端退出中断，可直接重试或关闭归档。';
  }
  return '点击「看现场」查看执行详情或继续推进。';
}

export function loadHiddenMissionIds(surfaceId: string): string[] {
  try {
    if (typeof window === 'undefined') return [];
    const raw = window.localStorage.getItem(`${HIDDEN_MISSIONS_STORAGE_PREFIX}${surfaceId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function saveHiddenMissionIds(surfaceId: string, ids: string[]): void {
  try {
    if (typeof window === 'undefined') return;
    const key = `${HIDDEN_MISSIONS_STORAGE_PREFIX}${surfaceId}`;
    if (ids.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(Array.from(new Set(ids)).slice(0, 300)));
    }
  } catch {
    // ignore
  }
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
      .map((a) => {
        const parts: string[] = [
          `id=${a.id}`,
          `engine=${a.engineLabel}${a.profile?.modelId ? `/${a.profile.modelId}` : ''}`,
          `status=${a.status}`,
        ];
        if (a.specialty) parts.push(`擅长=${a.specialty}`);
        if (a.profile?.activeFocus?.length) parts.push(`近期聚焦=${a.profile.activeFocus.slice(0, 3).join('/')}`);
        if (a.profile?.personaSummary?.trim()) parts.push(`风格="${a.profile.personaSummary.trim()}"`);
        if (a.profile && (a.profile.totalCompleted > 0 || a.profile.totalFailed > 0)) {
          parts.push(`战绩=${a.profile.totalCompleted}成/${a.profile.totalFailed}败`);
        }
        return `- ${a.displayLabel} (${parts.join(', ')})`;
      })
      .join('\n')
    : '- 暂无已注册助理';

  const runningCount = overview
    ? overview.workers.filter((w) => isActiveWorkerStatus(w.status)).length
      + (overview.delegations?.filter((d) => isActiveDelegationStatus(d.status)).length ?? 0)
    : 0;
  const pendingApprovals = overview?.pendingApprovals.filter((a) => a.status === 'pending').length ?? 0;
  const activeAlerts = overview?.activeAlerts.filter((a) => a.status === 'active').length ?? 0;

  return [
    `[Super Agent 全局上下文 | 身份：${chiefDisplayName} (L2 总管)]`,
    `当前态势：总任务 ${overview?.historyTotals?.missions ?? overview?.missions.length ?? 0}，运行中 ${runningCount}，待拍板 ${pendingApprovals}，活跃提醒 ${activeAlerts}。`,
    `可用助理团队：\n${roster}`,
    `调度指引：`,
    `- 你可以直接回答用户问题，也可以主动调用 super_agent_* 工具协同团队。`,
    `- 需要先规划方案让用户在右侧画布上审阅/调整后再启动时，调用 super_agent_propose_workflow，传入 title、summary 和结构化 steps（每步含 id、title、summary、leadAssistantId、dependsOnStepIds、doneMeans、readonly 等），系统会直接把可编辑作战图推送到画布待用户确认启动。`,
    `- 需要把任务分派给某位助理时，调用 super_agent_dispatch，传 callerTier="chief"、leadAssistantId（上述 id 或名字）、title、summary（完整要求）即可直接在该助理会话中启动执行；普通目录或无项目时也可直接委派（可选传 workspacePath）；仅需只读调研时再传 templateIds=["researcher"]。`,
    `- 需要多位助理按先后顺序接力协作时，可在后续任务的 super_agent_dispatch 中传入 dependsOnMissionIds=[前置任务ID]（及可选 workflowId），系统会在前置任务完成后自动启动下游助理；若前置失败或中止，下游排队任务会自动取消。`,
    `- 需要汇报团队进度或巡检异常时，优先调用 super_agent_overview / super_agent_patrol / super_agent_chief_search 获取实时数据后再答复。`,
    `- 需要忽略或清空过时预警时，调用 super_agent_dismiss_alert（传 alertId 清理单条，或 dismissAll=true 及可选 kind 批量清理）；需要取消或归档排队/运行中/已中断任务时，调用 super_agent_cancel_mission（传 missionId 关闭单条，或 clearInterrupted=true 一键归档全部历史中断单，不会误伤其他运行中任务）。`,
    `- 回复简洁清晰、避免内部术语。`,
    ``,
    userText,
  ].join('\n');
}
