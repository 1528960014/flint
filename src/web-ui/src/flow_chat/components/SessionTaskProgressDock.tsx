import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
} from 'lucide-react';

import { useSessionTaskProgress } from '../hooks/useSessionTaskProgress';
import type {
  SessionTaskMilestone,
  SessionTaskModeId,
  SessionTaskTodoItem,
} from '../services/sessionTaskProgress';
import { DEFERRED_TOOL_GATEWAY_NAME } from '../utils/toolInvocationIdentity';
import './SessionTaskProgressDock.scss';

export interface SessionTaskProgressDockProps {
  sessionId?: string | null;
  /**
   * Reserved expansion port for a future right-hand command cockpit panel.
   * Rendered only when provided.
   */
  onExpandToPanel?: () => void;
}

const MODE_LABEL_KEYS: Record<SessionTaskModeId, string> = {
  autopilot: 'sessionTaskDock.modeLabel.autopilot',
  standard: 'sessionTaskDock.modeLabel.standard',
  plan: 'sessionTaskDock.modeLabel.plan',
  review: 'sessionTaskDock.modeLabel.review',
  research: 'sessionTaskDock.modeLabel.research',
  freehand: 'sessionTaskDock.modeLabel.freehand',
};

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}:${String(minutes % 60).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function milestoneStatusKey(status: SessionTaskMilestone['status']): string {
  switch (status) {
    case 'done':
      return 'sessionTaskDock.statusDone';
    case 'in_progress':
      return 'sessionTaskDock.statusInProgress';
    case 'blocked':
      return 'sessionTaskDock.statusBlocked';
    default:
      return 'sessionTaskDock.statusPending';
  }
}

function todoStatusKey(status: SessionTaskTodoItem['status']): string {
  switch (status) {
    case 'completed':
      return 'sessionTaskDock.statusDone';
    case 'in_progress':
      return 'sessionTaskDock.statusInProgress';
    case 'failed':
      return 'sessionTaskDock.statusFailed';
    case 'cancelled':
      return 'sessionTaskDock.statusCancelled';
    default:
      return 'sessionTaskDock.statusPending';
  }
}

const MilestoneIcon: React.FC<{ status: SessionTaskMilestone['status'] }> = ({ status }) => (
  <span className={`flint-task-dock__status-icon flint-task-dock__status-icon--${status}`} aria-hidden="true">
    {status === 'done' ? '✓' : status === 'in_progress' ? '◐' : status === 'blocked' ? '!' : '○'}
  </span>
);

const TodoIcon: React.FC<{ status: SessionTaskTodoItem['status'] }> = ({ status }) => (
  <span className={`flint-task-dock__status-icon flint-task-dock__status-icon--${status}`} aria-hidden="true">
    {status === 'completed' ? '✓' : status === 'in_progress' ? '◐' : status === 'failed' ? '×' : status === 'cancelled' ? '–' : '○'}
  </span>
);

/**
 * Session-level 6-mode adaptive task dock above the composer.
 * Collapsed: one ~36px row (mode badge + progress + heartbeat + expander).
 * Expanded: mode-specific detail list, popping up without covering the input.
 * Renders nothing (zero space) when the projection is invisible.
 */
export const SessionTaskProgressDock: React.FC<SessionTaskProgressDockProps> = ({
  sessionId,
  onExpandToPanel,
}) => {
  const { t } = useTranslation('flow-chat');
  const progress = useSessionTaskProgress(sessionId);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!progress?.visible) setExpanded(false);
  }, [progress?.visible]);

  const handleToggle = useCallback(() => setExpanded((prev) => !prev), []);
  const handleOpenPanel = useCallback(() => onExpandToPanel?.(), [onExpandToPanel]);

  const modeLabel = useMemo(
    () => (progress ? t(MODE_LABEL_KEYS[progress.mode]) : ''),
    [progress, t],
  );

  if (!progress || !progress.visible) return null;

  const { heartbeat, pulse } = progress;
  const isAttention = progress.autopilot?.blocked === true;
  const hasExpandableDetail = progress.mode !== 'freehand';

  const summaryParts: string[] = [];
  if (progress.autopilot) {
    summaryParts.push(t('sessionTaskDock.milestoneProgress', {
      completed: progress.autopilot.doneCount,
      total: progress.autopilot.totalCount,
    }));
    const current = progress.autopilot.milestones.find((milestone) => milestone.status === 'in_progress')
      ?? progress.autopilot.milestones.find((milestone) => milestone.status === 'blocked');
    if (current) summaryParts.push(current.title);
  } else if (progress.todo) {
    summaryParts.push(t('sessionTaskDock.taskProgress', {
      completed: progress.todo.completed,
      total: progress.todo.effectiveTotal,
    }));
    const current = progress.todo.items.find((item) => item.status === 'in_progress')
      ?? progress.todo.items.find((item) => item.status === 'pending');
    if (current) summaryParts.push(current.content);
  } else if (progress.plan) {
    summaryParts.push(t(`sessionTaskDock.planStage.${progress.plan.stage}`));
    if (progress.plan.researchedFileCount > 0) {
      summaryParts.push(t('sessionTaskDock.planFiles', { count: progress.plan.researchedFileCount }));
    }
  } else if (progress.review) {
    summaryParts.push(t('sessionTaskDock.reviewInspected', { count: progress.review.inspectedFileCount }));
    summaryParts.push(t('sessionTaskDock.reviewFindings', {
      p0: progress.review.findings.p0,
      p1: progress.review.findings.p1,
      p2: progress.review.findings.p2,
    }));
  } else if (progress.research) {
    summaryParts.push(t('sessionTaskDock.researchSources', { count: progress.research.sourceCount }));
    summaryParts.push(t('sessionTaskDock.researchSubagents', { count: progress.research.subagentCount }));
  } else if (pulse.active) {
    summaryParts.push(t('sessionTaskDock.pulseRunning', { count: pulse.stepCount }));
  }

  const heartbeatParts: string[] = [];
  if (heartbeat.activeToolName === 'AgentWait') {
    if (heartbeat.agentWait && heartbeat.agentWait.totalCount > 1) {
      heartbeatParts.push(t('sessionTaskDock.waitingSubagentsProgress', {
        completed: heartbeat.agentWait.completedCount,
        total: heartbeat.agentWait.totalCount,
      }));
    } else {
      heartbeatParts.push(t('sessionTaskDock.waitingSubagents'));
    }
  } else if (heartbeat.activeToolName && heartbeat.activeToolName !== DEFERRED_TOOL_GATEWAY_NAME) {
    heartbeatParts.push(heartbeat.activeToolName);
  }
  if (heartbeat.runningBgJobCount > 0) {
    heartbeatParts.push(t('sessionTaskDock.bgJobs', { count: heartbeat.runningBgJobCount }));
  }
  if (heartbeat.elapsedMs !== undefined) heartbeatParts.push(formatElapsed(heartbeat.elapsedMs));

  return (
    <div
      className={[
        'flint-task-dock',
        isAttention ? 'flint-task-dock--attention' : '',
        progress.mode === 'freehand' ? 'flint-task-dock--pulse' : '',
      ].filter(Boolean).join(' ')}
      data-openbitfun-component="session-task-dock"
      data-openbitfun-part="root"
      data-openbitfun-mode={progress.mode}
      data-openbitfun-state={expanded ? 'expanded' : 'collapsed'}
      data-testid="session-task-dock"
    >
      {expanded && (
        <div
          className="flint-task-dock__panel"
          data-openbitfun-component="session-task-dock"
          data-openbitfun-part="panel"
          data-testid="session-task-dock-panel"
        >
          {progress.autopilot && (
            <>
              {progress.autopilot.goal && (
                <div className="flint-task-dock__panel-goal" title={progress.autopilot.goal}>
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.goalTitle')}</span>
                  <span className="flint-task-dock__panel-goal-text">{progress.autopilot.goal}</span>
                </div>
              )}
              {(progress.autopilot.planPath || progress.autopilot.verificationMode) && (
                <div className="flint-task-dock__panel-meta">
                  {progress.autopilot.planPath && (
                    <div className="flint-task-dock__panel-meta-row">
                      <span className="flint-task-dock__panel-label">{t('sessionTaskDock.autopilotPlanLabel')}</span>
                      <span className="flint-task-dock__panel-mono">{progress.autopilot.planPath}</span>
                    </div>
                  )}
                  {progress.autopilot.verificationMode && (
                    <div className="flint-task-dock__panel-meta-row">
                      <span className="flint-task-dock__panel-label">{t('sessionTaskDock.autopilotVerifyModeLabel')}</span>
                      <span className="flint-task-dock__panel-mono">{progress.autopilot.verificationMode}</span>
                    </div>
                  )}
                </div>
              )}
              {isAttention && (
                <div className="flint-task-dock__panel-attention" data-testid="session-task-dock-attention">
                  <AlertTriangle size={13} aria-hidden="true" />
                  <span>{t('sessionTaskDock.attentionBlocked')}</span>
                </div>
              )}
              <ul className="flint-task-dock__panel-list">
                {progress.autopilot.milestones.map((milestone) => (
                  <li
                    key={milestone.id}
                    className="flint-task-dock__panel-item"
                    data-openbitfun-status={milestone.status}
                    title={milestone.note ?? milestone.evidence}
                  >
                    <MilestoneIcon status={milestone.status} />
                    <span className="flint-task-dock__panel-item-title">{milestone.title}</span>
                    <span className="flint-task-dock__panel-item-status">
                      {t(milestoneStatusKey(milestone.status))}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {progress.todo && !progress.autopilot && (
            <ul className="flint-task-dock__panel-list">
              {progress.todo.items.map((item) => (
                <li
                  key={item.id}
                  className="flint-task-dock__panel-item"
                  data-openbitfun-status={item.status}
                >
                  <TodoIcon status={item.status} />
                  <span className="flint-task-dock__panel-item-title">{item.content}</span>
                  <span className="flint-task-dock__panel-item-status">
                    {t(todoStatusKey(item.status))}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {progress.plan && (
            <div className="flint-task-dock__panel-meta">
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.stageLabel')}</span>
                <span>{t(`sessionTaskDock.planStage.${progress.plan.stage}`)}</span>
              </div>
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.planFilesLabel')}</span>
                <span>{t('sessionTaskDock.planFiles', { count: progress.plan.researchedFileCount })}</span>
              </div>
              {progress.plan.searchQueryCount > 0 && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.planSearchesLabel')}</span>
                  <span>{progress.plan.searchQueryCount}</span>
                </div>
              )}
              {progress.plan.savedPlanPath && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.savedPlanLabel')}</span>
                  <span className="flint-task-dock__panel-mono">{progress.plan.savedPlanPath}</span>
                </div>
              )}
            </div>
          )}
          {progress.review && (
            <div className="flint-task-dock__panel-meta">
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.reviewInspectedLabel')}</span>
                <span>{t('sessionTaskDock.reviewInspected', { count: progress.review.inspectedFileCount })}</span>
              </div>
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.reviewFindingsLabel')}</span>
                <span>{t('sessionTaskDock.reviewFindings', {
                  p0: progress.review.findings.p0,
                  p1: progress.review.findings.p1,
                  p2: progress.review.findings.p2,
                })}</span>
              </div>
              {progress.review.verdict && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.reviewVerdictLabel')}</span>
                  <span>
                    {progress.review.verdict === 'pass'
                      ? t('sessionTaskDock.reviewVerdictPass')
                      : t('sessionTaskDock.reviewVerdictBlocked')}
                  </span>
                </div>
              )}
              {progress.review.savedReportPath && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.reviewReportLabel')}</span>
                  <span className="flint-task-dock__panel-mono">{progress.review.savedReportPath}</span>
                </div>
              )}
            </div>
          )}
          {progress.research && (
            <div className="flint-task-dock__panel-meta">
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.researchSourcesLabel')}</span>
                <span>{t('sessionTaskDock.researchSources', { count: progress.research.sourceCount })}</span>
              </div>
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.researchSubagentsLabel')}</span>
                <span>{t('sessionTaskDock.researchSubagents', { count: progress.research.subagentCount })}</span>
              </div>
              <div className="flint-task-dock__panel-meta-row">
                <span className="flint-task-dock__panel-label">{t('sessionTaskDock.researchEvidenceLabel')}</span>
                <span>{t('sessionTaskDock.researchEvidence', { count: progress.research.evidenceCardCount })}</span>
              </div>
              {progress.research.draftRound > 0 && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.researchDraftLabel')}</span>
                  <span>
                    {t('sessionTaskDock.researchDraftRound', { count: progress.research.draftRound })}
                    {progress.research.counterChecked ? ` · ${t('sessionTaskDock.researchCounterChecked')}` : ''}
                  </span>
                </div>
              )}
              {progress.research.savedReportPath && (
                <div className="flint-task-dock__panel-meta-row">
                  <span className="flint-task-dock__panel-label">{t('sessionTaskDock.researchReportLabel')}</span>
                  <span className="flint-task-dock__panel-mono">{progress.research.savedReportPath}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        className="flint-task-dock__row"
        onClick={hasExpandableDetail ? handleToggle : undefined}
        aria-expanded={expanded}
        data-testid="session-task-dock-toggle"
      >
        {heartbeat.turnInProgress ? (
          <Loader2 size={12} className="flint-task-dock__spinner" aria-hidden="true" />
        ) : (
          <span className="flint-task-dock__mode-dot" aria-hidden="true" />
        )}
        <span className="flint-task-dock__mode-label">{modeLabel}</span>
        {summaryParts.length > 0 && (
          <span className="flint-task-dock__summary">
            {summaryParts.map((part, index) => (
              <span key={index} className="flint-task-dock__summary-part">{part}</span>
            ))}
          </span>
        )}
        {heartbeatParts.length > 0 && (
          <span className="flint-task-dock__heartbeat">{heartbeatParts.join(' · ')}</span>
        )}
        {hasExpandableDetail && (
          <span className="flint-task-dock__chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </span>
        )}
        {onExpandToPanel && (
          <span
            role="button"
            tabIndex={-1}
            className="flint-task-dock__panel-link"
            data-testid="session-task-dock-panel-link"
            onClick={(event) => {
              event.stopPropagation();
              handleOpenPanel();
            }}
            aria-label={t('sessionTaskDock.openPanel')}
            title={t('sessionTaskDock.openPanel')}
          >
            <ExternalLink size={12} />
          </span>
        )}
      </button>
    </div>
  );
};

SessionTaskProgressDock.displayName = 'SessionTaskProgressDock';
