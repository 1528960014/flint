import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import type { DelegationActiveJobView, DelegationProgress } from '@/core/super-agent/types';
import {
  clampBgJobTail,
  formatSilentDuration,
  pickActiveBgJob,
} from './superAgentViewModel';

const reported = (n: number | undefined): n is number => n != null && Number.isFinite(n) && n >= 0;

const jobTitle = (job: DelegationActiveJobView): string => job.title.trim() || job.jobId;

/** Canvas nodes use a short line; details and the tooltip include the actual usage sample.
 * When `delegationId` is given, streaming heartbeats from the store override the
 * (possibly stale) overview snapshot without re-rendering the whole canvas.
 * When the delegation carries host background jobs (`activeJobs`), the most
 * actionable one gets a restrained single line with a wake badge and a yellow
 * silent-stall badge; compact canvas nodes show only that line. */
export function DelegationProgressLine({ progress, activeJobs, delegationId, compact = false }: {
  progress?: DelegationProgress | null;
  activeJobs?: readonly DelegationActiveJobView[] | null;
  delegationId?: string;
  compact?: boolean;
}) {
  const { t, formatNumber } = useI18n('scenes/profile');
  const live = useSuperAgentStore((s) => (delegationId ? s.progressByDelegation[delegationId] : undefined));
  const active = live?.progress ?? progress;
  const job = pickActiveBgJob(activeJobs);
  const wakeCount = active?.wakeCount ?? 0;
  const progressText = renderProgressText(active, { t, formatNumber });
  if (!progressText && !job) return null;
  const showProgressText = Boolean(progressText) && !(compact && job);
  return (
    <span
      className={job ? 'sa2-progress sa2-progress--with-job' : 'sa2-progress'}
      title={progressText?.full || undefined}
    >
      {progressText && showProgressText && (compact ? progressText.short : progressText.full)}
      {job && <DelegationJobLine job={job} wakeCount={wakeCount} />}
    </span>
  );
}

interface ProgressText {
  short: string;
  full: string;
}

/** Only the two i18n members the progress text needs, not the whole hook return. */
type I18nProgressHelpers = Pick<ReturnType<typeof useI18n>, 't' | 'formatNumber'>;

function renderProgressText(
  active: DelegationProgress | null | undefined,
  { t, formatNumber }: I18nProgressHelpers,
): ProgressText | null {
  if (!active) return null;
  const { roundIndex, inputTokens, cachedTokens, contextTokens, lastToolName, phase } = active;
  const round = reported(roundIndex) && t('superAgent.progress.round', { round: formatNumber(roundIndex) });
  const input = reported(inputTokens) && t('superAgent.progress.input', { tokens: formatNumber(inputTokens) });
  const cached = reported(cachedTokens) && t('superAgent.progress.cached', { tokens: formatNumber(cachedTokens) });
  const context = reported(contextTokens) && t('superAgent.progress.context', { tokens: formatNumber(contextTokens) });
  const hit = reported(inputTokens) && inputTokens > 0 && reported(cachedTokens) && cachedTokens <= inputTokens
    && t('superAgent.progress.hitRate', {
      rate: formatNumber(cachedTokens / inputTokens, { style: 'percent', maximumFractionDigits: 1 }),
    });
  let stage: string | undefined;
  switch (phase) {
    case 'model': stage = t('superAgent.progress.model'); break;
    case 'thinking': stage = t('superAgent.progress.thinking'); break;
    case 'responding': stage = t('superAgent.progress.responding'); break;
    case 'planning': stage = t('superAgent.progress.planning'); break;
    case 'tool': stage = lastToolName || t('superAgent.progress.tool'); break;
  }
  const lastTool = phase !== 'tool' && lastToolName && t('superAgent.progress.lastTool', { name: lastToolName });
  const full = [round, stage, input, cached, hit, context, lastTool].filter(Boolean).join(' · ');
  if (!full) return null;
  const short = [round, hit || input || context || cached, stage || lastToolName].filter(Boolean).join(' · ');
  return { short, full };
}

/** Restrained one-line summary of the active background job: `title · tail`
 * ellipsized by CSS, plus a wake badge (`wakeCount > 0`) and a yellow silent
 * badge once the host marks the job as stalled. */
function DelegationJobLine({ job, wakeCount }: { job: DelegationActiveJobView; wakeCount: number }) {
  const { t } = useI18n('scenes/profile');
  const tail = clampBgJobTail(job.lastOutputLine);
  const main = [jobTitle(job), tail].filter(Boolean).join(' · ');
  const stalled = job.stalled === true;
  const duration = formatSilentDuration(job.silentSecs);
  return (
    <span className="sa2-jobline" data-testid="sa-jobline">
      <span className="sa2-jobline__main" title={main}>{main}</span>
      {wakeCount > 0 && (
        <span
          className="sa2-jobline__wakes"
          title={t('superAgent.progress.wakeBadgeTitle', { count: wakeCount })}
        >
          {t('superAgent.progress.wakeBadge', { count: wakeCount })}
        </span>
      )}
      {stalled && (
        <span
          className="sa2-jobline__stall"
          title={t('superAgent.progress.silentBadgeTitle', { duration })}
        >
          {t('superAgent.progress.silentBadge', { duration })}
        </span>
      )}
    </span>
  );
}

/** Detail strip for the LivePane and the canvas inspector: one restrained row
 * per active background job with title, cwd, status, silent seconds and the
 * latest output tail. Hidden entirely when no job is running/failed/stalled. */
export function DelegationActiveJobsStrip({ jobs }: { jobs?: readonly DelegationActiveJobView[] | null }) {
  const { t } = useI18n('scenes/profile');
  const visible = (jobs ?? []).filter((job) => {
    const status = job.status?.toLowerCase();
    return status === 'running' || status === 'failed' || status === 'starting' || job.stalled === true;
  });
  if (!visible.length) return null;
  return (
    <div className="sa2-active-jobs" data-testid="sa-active-jobs">
      <span className="sa2-active-jobs__label">
        {t('superAgent.activeJobs.title', { count: visible.length })}
      </span>
      <div className="sa2-active-jobs__list">
        {visible.map((job) => <DelegationActiveJobRow key={job.jobId || job.title} job={job} />)}
      </div>
    </div>
  );
}

const JOB_STATUS_KEYS: Record<string, string> = {
  running: 'statusRunning',
  starting: 'statusStarting',
  completed: 'statusCompleted',
  failed: 'statusFailed',
  cancelled: 'statusCancelled',
};

function DelegationActiveJobRow({ job }: { job: DelegationActiveJobView }) {
  const { t } = useI18n('scenes/profile');
  const status = job.status?.toLowerCase() ?? '';
  const statusLabel = JOB_STATUS_KEYS[status]
    ? t(`superAgent.activeJobs.${JOB_STATUS_KEYS[status]}`)
    : job.status;
  const stalled = job.stalled === true;
  const failed = status === 'failed';
  const duration = formatSilentDuration(job.silentSecs);
  const tail = clampBgJobTail(job.lastOutputLine);
  const rowClass = [
    'sa2-active-job',
    stalled ? 'sa2-active-job--stalled' : '',
    failed ? 'sa2-active-job--failed' : '',
  ].filter(Boolean).join(' ');
  return (
    <div className={rowClass} data-testid={`sa-active-job-${job.jobId || job.title}`}>
      <div className="sa2-active-job__head">
        <span className="sa2-active-job__title" title={jobTitle(job)}>{jobTitle(job)}</span>
        <span className="sa2-active-job__status">{statusLabel}</span>
        {job.cwd && <span className="sa2-active-job__cwd" title={job.cwd}>{job.cwd}</span>}
        <span
          className={`sa2-active-job__silent${stalled ? ' sa2-active-job__silent--warn' : ''}`}
          title={stalled
            ? t('superAgent.progress.silentBadgeTitle', { duration })
            : t('superAgent.activeJobs.silentTitle', { duration })}
        >
          {t('superAgent.progress.silentBadge', { duration })}
        </span>
      </div>
      {tail && <div className="sa2-active-job__tail" title={tail}>{tail}</div>}
    </div>
  );
}
