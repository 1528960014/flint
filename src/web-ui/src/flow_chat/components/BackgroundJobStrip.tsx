import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Square,
  StopCircle,
  Terminal,
  X,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { FlintBackgroundJob } from '@/core/orchestration/types';
import './BackgroundJobStrip.scss';

export interface BackgroundJobStripProps {
  sessionId?: string;
}

function formatDuration(startedAt: string, finishedAt: string | null | undefined, nowMs: number): string {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return '0s';
  const end = finishedAt ? Date.parse(finishedAt) : nowMs;
  const totalSeconds = Math.max(0, Math.floor(((Number.isNaN(end) ? nowMs : end) - start) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  if (minutes > 0) {
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${seconds}s`;
}

const AUTO_DISMISS_COMPLETED_MS = 3500;
const AUTO_DISMISS_FAILED_MS = 15000;

export const BackgroundJobStrip: React.FC<BackgroundJobStripProps> = ({ sessionId }) => {
  const { t } = useI18n('flow-chat');
  const allJobs = useOrchestrationStore(state => state.bgJobs);
  const loadBgJobs = useOrchestrationStore(state => state.loadBgJobs);
  const cancelBgJob = useOrchestrationStore(state => state.cancelBgJob);
  const dismissBgJob = useOrchestrationStore(state => state.dismissBgJob);
  const readBgJobLog = useOrchestrationStore(state => state.readBgJobLog);

  const sessionJobs = useMemo(
    () => (sessionId ? allJobs.filter(job => job.sessionId === sessionId && !job.dismissed) : []),
    [allJobs, sessionId],
  );

  const hasRunning = useMemo(
    () => sessionJobs.some(job => job.status === 'running'),
    [sessionJobs],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
  const [logLinesByJob, setLogLinesByJob] = useState<Record<string, string[]>>({});
  const [busyJobIds, setBusyJobIds] = useState<Record<string, boolean>>({});
  const autoDismissingRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!sessionId) return;
    void loadBgJobs(sessionId);
  }, [sessionId, loadBgJobs]);

  useEffect(() => {
    if (!hasRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunning]);

  const expandedJob = useMemo(
    () => (expandedJobId ? sessionJobs.find(job => job.id === expandedJobId) : undefined),
    [expandedJobId, sessionJobs],
  );

  useEffect(() => {
    const jobId = expandedJob?.id;
    if (!jobId) return;
    let cancelled = false;
    void readBgJobLog(jobId, 80).then(detail => {
      if (cancelled || !detail) return;
      setLogLinesByJob(prev => ({ ...prev, [jobId]: detail.tailLines }));
    });
    return () => {
      cancelled = true;
    };
  }, [expandedJob?.id, expandedJob?.lineCount, expandedJob?.status, readBgJobLog]);

  useEffect(() => {
    const timers: number[] = [];
    const activeJobIds = new Set(sessionJobs.map(job => job.id));
    for (const id of autoDismissingRef.current) {
      if (!activeJobIds.has(id)) autoDismissingRef.current.delete(id);
    }

    for (const job of sessionJobs) {
      if (job.status === 'running') continue;
      if (expandedJobId === job.id) continue;
      if (autoDismissingRef.current.has(job.id)) continue;

      const baseDelay = job.status === 'failed' ? AUTO_DISMISS_FAILED_MS : AUTO_DISMISS_COMPLETED_MS;
      const finishedMs = job.finishedAt ? Date.parse(job.finishedAt) : Number.NaN;
      const remainingMs = Number.isNaN(finishedMs)
        ? baseDelay
        : Math.max(0, finishedMs + baseDelay - Date.now());

      const timer = window.setTimeout(() => {
        autoDismissingRef.current.add(job.id);
        void dismissBgJob(job.id).catch(() => {
          autoDismissingRef.current.delete(job.id);
        });
      }, remainingMs);
      timers.push(timer);
    }

    return () => {
      timers.forEach(timer => window.clearTimeout(timer));
    };
  }, [sessionJobs, expandedJobId, dismissBgJob]);

  const handleToggleExpand = useCallback((job: FlintBackgroundJob) => {
    setExpandedJobId(prev => (prev === job.id ? null : job.id));
  }, []);

  const handleCancel = useCallback(async (jobId: string) => {
    setBusyJobIds(prev => ({ ...prev, [jobId]: true }));
    try {
      await cancelBgJob(jobId);
    } finally {
      setBusyJobIds(prev => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }, [cancelBgJob]);

  const handleDismiss = useCallback(async (jobId: string) => {
    setBusyJobIds(prev => ({ ...prev, [jobId]: true }));
    try {
      await dismissBgJob(jobId);
      setExpandedJobId(prev => (prev === jobId ? null : prev));
    } finally {
      setBusyJobIds(prev => {
        const next = { ...prev };
        delete next[jobId];
        return next;
      });
    }
  }, [dismissBgJob]);

  if (!sessionId || sessionJobs.length === 0) {
    return null;
  }

  const runningCount = sessionJobs.filter(job => job.status === 'running').length;

  return (
    <div
      className="flint-bg-job-strip"
      data-openbitfun-component="chat-input"
      data-openbitfun-part="backgroundJobs"
      data-testid="background-job-strip"
      role="region"
      aria-label={t('backgroundJobs.regionLabel')}
    >
      {runningCount > 0 && (
        <div
          className="flint-bg-job-strip__header"
          data-openbitfun-component="chat-input"
          data-openbitfun-part="backgroundJobsHeader"
        >
          <span className="flint-bg-job-strip__header-badge">
            <Terminal size={12} aria-hidden="true" />
            <span>{t('backgroundJobs.runningCount', { count: runningCount })}</span>
          </span>
          <span className="flint-bg-job-strip__header-hint">
            {t('backgroundJobs.chatStaysFree')}
          </span>
        </div>
      )}

      <div
        className="flint-bg-job-strip__list"
        data-openbitfun-component="chat-input"
        data-openbitfun-part="backgroundJobsList"
      >
        {sessionJobs.map(job => {
          const isRunning = job.status === 'running';
          const isExpanded = expandedJobId === job.id;
          const isBusy = Boolean(busyJobIds[job.id]);
          const elapsed = formatDuration(job.startedAt, job.finishedAt, nowMs);
          const tailLines = logLinesByJob[job.id];

          const statusLabel =
            job.status === 'running'
              ? t('backgroundJobs.status.running')
              : job.status === 'completed'
                ? t('backgroundJobs.status.completed')
                : job.status === 'failed'
                  ? t('backgroundJobs.status.failed', { code: job.exitCode ?? '?' })
                  : t('backgroundJobs.status.cancelled');

          return (
            <div
              key={job.id}
              className={`flint-bg-job-strip__item flint-bg-job-strip__item--${job.status}`}
              data-openbitfun-component="chat-input"
              data-openbitfun-part="backgroundJobItem"
              data-testid={`bg-job-item-${job.id}`}
            >
              <div className="flint-bg-job-strip__row">
                <button
                  type="button"
                  className="flint-bg-job-strip__main"
                  onClick={() => handleToggleExpand(job)}
                  aria-expanded={isExpanded}
                  title={isExpanded ? t('backgroundJobs.actions.hideLog') : t('backgroundJobs.actions.viewLog')}
                >
                  <span className="flint-bg-job-strip__status-icon" aria-hidden="true">
                    {job.status === 'running' && (
                      <span className="flint-bg-job-strip__pulse-dot" />
                    )}
                    {job.status === 'completed' && <CheckCircle2 size={13} />}
                    {job.status === 'failed' && <AlertCircle size={13} />}
                    {job.status === 'cancelled' && <StopCircle size={13} />}
                  </span>

                  <span className="flint-bg-job-strip__title">{job.title}</span>

                  <span className="flint-bg-job-strip__meta">
                    <span className="flint-bg-job-strip__elapsed">{elapsed}</span>
                    {!isRunning && (
                      <span className="flint-bg-job-strip__status-text">{statusLabel}</span>
                    )}
                  </span>

                  {job.lastOutputLine && (
                    <span className="flint-bg-job-strip__preview">{job.lastOutputLine}</span>
                  )}
                </button>

                <div className="flint-bg-job-strip__actions">
                  <button
                    type="button"
                    className="flint-bg-job-strip__action-btn"
                    onClick={() => handleToggleExpand(job)}
                    aria-label={isExpanded ? t('backgroundJobs.actions.hideLog') : t('backgroundJobs.actions.viewLog')}
                    title={isExpanded ? t('backgroundJobs.actions.hideLog') : t('backgroundJobs.actions.viewLog')}
                    data-testid={`bg-job-toggle-${job.id}`}
                  >
                    {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  </button>

                  {isRunning ? (
                    <button
                      type="button"
                      className="flint-bg-job-strip__action-btn flint-bg-job-strip__action-btn--danger"
                      onClick={() => void handleCancel(job.id)}
                      disabled={isBusy}
                      aria-label={t('backgroundJobs.actions.stop')}
                      title={t('backgroundJobs.actions.stopTooltip')}
                      data-testid={`bg-job-stop-${job.id}`}
                    >
                      <Square size={11} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="flint-bg-job-strip__action-btn"
                      onClick={() => void handleDismiss(job.id)}
                      disabled={isBusy}
                      aria-label={t('backgroundJobs.actions.dismiss')}
                      title={t('backgroundJobs.actions.dismiss')}
                      data-testid={`bg-job-dismiss-${job.id}`}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>

              {isExpanded && (
                <div className="flint-bg-job-strip__drawer" data-testid={`bg-job-log-${job.id}`}>
                  <div className="flint-bg-job-strip__drawer-cmd" title={job.command}>
                    <code>$ {job.command}</code>
                  </div>
                  <pre className="flint-bg-job-strip__drawer-log">
                    {tailLines && tailLines.length > 0
                      ? tailLines.join('\n')
                      : t('backgroundJobs.emptyOutput')}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
