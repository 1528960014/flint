import React, { useCallback, useEffect, useState } from 'react';
import { Bot, CheckCircle2, FileText, Loader2, Plus, Square, Terminal, X, XCircle } from 'lucide-react';
import { Button } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { FlintBackgroundJob, FlintBackgroundWorker } from '@/core/orchestration/types';

export interface InspectorRunTabProps {
  sessionId: string | null;
  canOpen: boolean;
  onCreateTerminal: () => void;
}

const ACTIVE_WORKER_STATUSES = new Set(['starting', 'working', 'waiting']);

function formatJobDuration(startedAt: string, finishedAt?: string | null): string {
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return '';
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${rem}s`;
}

export const InspectorRunTab: React.FC<InspectorRunTabProps> = ({
  sessionId,
  canOpen,
  onCreateTerminal,
}) => {
  const { t } = useI18n('components');
  const bgJobs = useOrchestrationStore(state => state.bgJobs);
  const bgJobsLoaded = useOrchestrationStore(state => state.bgJobsLoaded);
  const loadBgJobs = useOrchestrationStore(state => state.loadBgJobs);
  const cancelBgJob = useOrchestrationStore(state => state.cancelBgJob);
  const dismissBgJob = useOrchestrationStore(state => state.dismissBgJob);
  const readBgJobLog = useOrchestrationStore(state => state.readBgJobLog);
  const workers = useOrchestrationStore(state => state.workers);
  const workersLoaded = useOrchestrationStore(state => state.workersLoaded);
  const loadWorkers = useOrchestrationStore(state => state.loadWorkers);
  const stopWorker = useOrchestrationStore(state => state.stopWorker);

  const [expandedLogJobId, setExpandedLogJobId] = useState<string | null>(null);
  const [logLines, setLogLines] = useState<Record<string, string[]>>({});
  const [loadingLogId, setLoadingLogId] = useState<string | null>(null);

  useEffect(() => {
    if (!bgJobsLoaded) void loadBgJobs(sessionId ?? undefined);
  }, [bgJobsLoaded, loadBgJobs, sessionId]);

  useEffect(() => {
    if (!workersLoaded) void loadWorkers();
  }, [workersLoaded, loadWorkers]);

  const visibleJobs: FlintBackgroundJob[] = bgJobs.filter(job => !job.dismissed);
  const activeWorkers: FlintBackgroundWorker[] = workers.filter(w => ACTIVE_WORKER_STATUSES.has(w.status));

  const toggleJobLog = useCallback(async (jobId: string) => {
    if (expandedLogJobId === jobId) {
      setExpandedLogJobId(null);
      return;
    }
    setExpandedLogJobId(jobId);
    setLoadingLogId(jobId);
    try {
      const detail = await readBgJobLog(jobId, 40);
      if (detail) {
        setLogLines(prev => ({ ...prev, [jobId]: detail.tailLines }));
      }
    } finally {
      setLoadingLogId(null);
    }
  }, [expandedLogJobId, readBgJobLog]);

  return (
    <div className="flint-conductor-inspector__run-pane" data-testid="inspector-run-pane">
      {/* Section 1: Detached Background Jobs */}
      <section className="flint-conductor-inspector__run-section">
        <div className="flint-conductor-inspector__section-heading">
          <span className="flint-conductor-inspector__section-dot is-accent" aria-hidden="true" />
          <span className="flint-conductor-inspector__section-label">{t('inspector.bgJobsSection')}</span>
          {visibleJobs.length > 0 && (
            <span className="flint-conductor-inspector__section-count">{visibleJobs.length}</span>
          )}
        </div>

        {visibleJobs.length === 0 ? (
          <div className="flint-conductor-inspector__empty-note is-compact">
            <span>{t('inspector.noBgJobs')}</span>
          </div>
        ) : (
          <div className="flint-conductor-inspector__run-cards">
            {visibleJobs.map(job => {
              const isRunning = job.status === 'running';
              const isLogOpen = expandedLogJobId === job.id;
              const lines = logLines[job.id];
              return (
                <article
                  key={job.id}
                  className={`flint-conductor-inspector__run-card${isRunning ? ' is-running' : ''}`}
                  data-testid="inspector-bg-job-card"
                >
                  <div className="flint-conductor-inspector__run-card-top">
                    <span className={`flint-conductor-inspector__job-icon is-${job.status}`} aria-hidden="true">
                      {isRunning ? <Loader2 size={13} className="is-spin" />
                        : job.status === 'completed' ? <CheckCircle2 size={13} />
                          : <XCircle size={13} />}
                    </span>
                    <span className="flint-conductor-inspector__run-card-title" title={job.title}>
                      {job.title}
                    </span>
                    <span className="flint-conductor-inspector__meta-chip">
                      {formatJobDuration(job.startedAt, job.finishedAt)}
                    </span>
                  </div>
                  <div className="flint-conductor-inspector__run-cmd" title={job.command}>
                    {job.command}
                  </div>
                  <div className="flint-conductor-inspector__run-card-foot">
                    <span className="flint-conductor-inspector__run-status-text">
                      {isRunning
                        ? t('inspector.jobRunning')
                        : job.exitCode !== null && job.exitCode !== undefined
                          ? t('inspector.jobExited', { code: job.exitCode })
                          : t(`inspector.jobStatus.${job.status}`)}
                    </span>
                    <div className="flint-conductor-inspector__run-card-actions">
                      <button
                        type="button"
                        className="flint-conductor-inspector__inline-filter"
                        onClick={() => void toggleJobLog(job.id)}
                      >
                        <FileText size={11} aria-hidden="true" />
                        <span>{isLogOpen ? t('inspector.hideLog') : t('inspector.viewLog')}</span>
                      </button>
                      {isRunning ? (
                        <button
                          type="button"
                          className="flint-conductor-inspector__inline-filter is-danger"
                          onClick={() => void cancelBgJob(job.id)}
                        >
                          <Square size={10} aria-hidden="true" />
                          <span>{t('inspector.stopJob')}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="flint-conductor-inspector__inline-filter"
                          aria-label={t('inspector.dismissJob')}
                          onClick={() => void dismissBgJob(job.id)}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                  {isLogOpen && (
                    <div className="flint-conductor-inspector__job-log">
                      {loadingLogId === job.id ? (
                        <div className="flint-conductor-inspector__job-log-empty">{t('inspector.loadingLog')}</div>
                      ) : lines && lines.length > 0 ? (
                        <pre className="flint-conductor-inspector__job-log-pre">{lines.join('\n')}</pre>
                      ) : (
                        <div className="flint-conductor-inspector__job-log-empty">
                          {job.lastOutputLine || t('inspector.emptyLog')}
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Active Background Workers */}
      {activeWorkers.length > 0 && (
        <section className="flint-conductor-inspector__run-section">
          <div className="flint-conductor-inspector__section-heading">
            <span className="flint-conductor-inspector__section-dot is-info" aria-hidden="true" />
            <span className="flint-conductor-inspector__section-label">{t('inspector.workersSection')}</span>
            <span className="flint-conductor-inspector__section-count">{activeWorkers.length}</span>
          </div>
          <div className="flint-conductor-inspector__run-cards">
            {activeWorkers.map(worker => (
              <article key={worker.id} className="flint-conductor-inspector__run-card" data-testid="inspector-worker-card">
                <div className="flint-conductor-inspector__run-card-top">
                  <Bot size={13} className="flint-conductor-inspector__job-icon is-running" aria-hidden="true" />
                  <span className="flint-conductor-inspector__run-card-title">{worker.title}</span>
                  {worker.branch && <span className="flint-conductor-inspector__meta-chip">{worker.branch}</span>}
                </div>
                {worker.lastReport && (
                  <p className="flint-conductor-inspector__worker-report">{worker.lastReport}</p>
                )}
                <div className="flint-conductor-inspector__run-card-foot">
                  <span className="flint-conductor-inspector__run-status-text">{worker.status}</span>
                  <button
                    type="button"
                    className="flint-conductor-inspector__inline-filter is-danger"
                    onClick={() => void stopWorker(worker.id)}
                  >
                    <Square size={10} aria-hidden="true" />
                    <span>{t('inspector.stopJob')}</span>
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {/* Section 3: Workspace Terminal Quick Launch */}
      <section className="flint-conductor-inspector__run-section">
        <div className="flint-conductor-inspector__section-heading">
          <Terminal size={12} aria-hidden="true" />
          <span className="flint-conductor-inspector__section-label">{t('inspector.terminalsSection')}</span>
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOpen}
          onClick={onCreateTerminal}
          leadingIcon={<Plus size={12} aria-hidden="true" />}
        >
          {t('canvas.empty.newTerminal')}
        </Button>
      </section>
    </div>
  );
};

export default InspectorRunTab;
