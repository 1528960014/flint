/**
 * Compact single-line timeline card for Autopilot milestone tools.
 *
 * Replaces the raw MCP JSON card for `ConfigureAutopilotGoal` and
 * `UpdateAutopilotMilestone` in the chat flow: collapsed by default, click to
 * inspect the exact snapshot that was recorded. Uses the tool-card height
 * contract so expanding inside the virtualized list never shifts layout.
 */

import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Circle, CircleDot, OctagonAlert, Target } from 'lucide-react';

import type { ToolCardProps } from '../types/flow-chat';
import { useToolCardDisclosure } from '../timeline/readerState';
import { useToolCardHeightContract } from './useToolCardHeightContract';
import {
  sessionTaskBaseToolName,
  type SessionTaskMilestone,
} from '../services/sessionTaskProgress';
import './AutopilotGoalToolCard.scss';

export const AUTOPILOT_CARD_TOOL_NAMES = new Set([
  'ConfigureAutopilotGoal',
  'UpdateAutopilotMilestone',
]);

export function isAutopilotMilestoneCardToolName(toolName: string): boolean {
  return AUTOPILOT_CARD_TOOL_NAMES.has(sessionTaskBaseToolName(toolName));
}

function readMilestone(raw: unknown): SessionTaskMilestone | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id : '';
  const title = typeof record.title === 'string' ? record.title : '';
  if (!id || !title) return null;
  const status = record.status;
  return {
    id,
    title,
    status: status === 'in_progress' || status === 'done' || status === 'blocked'
      ? status
      : 'pending',
    note: typeof record.note === 'string' && record.note.trim() ? record.note : undefined,
    evidence: typeof record.evidence === 'string' && record.evidence.trim() ? record.evidence : undefined,
  };
}

const MilestoneStatusIcon: React.FC<{ status: SessionTaskMilestone['status'] }> = ({ status }) => {
  switch (status) {
    case 'done':
      return <CheckCircle2 size={13} className="flint-autopilot-card__icon flint-autopilot-card__icon--done" aria-hidden="true" />;
    case 'in_progress':
      return <CircleDot size={13} className="flint-autopilot-card__icon flint-autopilot-card__icon--active" aria-hidden="true" />;
    case 'blocked':
      return <OctagonAlert size={13} className="flint-autopilot-card__icon flint-autopilot-card__icon--blocked" aria-hidden="true" />;
    default:
      return <Circle size={13} className="flint-autopilot-card__icon" aria-hidden="true" />;
  }
};

/**
 * One compact collapsed line per recorded event:
 * - ConfigureAutopilotGoal → "Goal locked · N milestones"
 * - UpdateAutopilotMilestone → "[id] Title → Status"
 */
export const AutopilotGoalToolCard: React.FC<ToolCardProps> = ({ toolItem }) => {
  const { t } = useTranslation('flow-chat');
  const { toolName, toolCall, toolResult } = toolItem;
  const [isExpanded, setIsExpanded] = useToolCardDisclosure('isExpanded');
  const toolId = toolItem.id;
  const { cardRootRef, applyExpandedState } = useToolCardHeightContract({
    toolId,
    toolName,
  });

  const baseToolName = sessionTaskBaseToolName(toolName);
  const input = (toolCall?.input ?? {}) as Record<string, unknown>;
  const failed = toolResult ? toolResult.success === false : false;

  const milestones = useMemo<SessionTaskMilestone[]>(() => {
    if (baseToolName !== 'ConfigureAutopilotGoal' || !Array.isArray(input.milestones)) return [];
    return (input.milestones as unknown[])
      .map(readMilestone)
      .filter((milestone): milestone is SessionTaskMilestone => milestone !== null);
  }, [baseToolName, input.milestones]);

  const goal = typeof input.goal === 'string' && input.goal.trim() ? input.goal.trim() : '';

  const updateRecord = useMemo(() => {
    if (baseToolName !== 'UpdateAutopilotMilestone') return null;
    const id = typeof input.id === 'string' ? input.id : '';
    const status = input.status;
    if (!id) return null;
    return {
      id,
      status: status === 'in_progress' || status === 'done' || status === 'blocked'
        ? status
        : 'pending' as SessionTaskMilestone['status'],
      note: typeof input.note === 'string' && input.note.trim() ? input.note.trim() : undefined,
      evidence: typeof input.evidence === 'string' && input.evidence.trim() ? input.evidence.trim() : undefined,
    };
  }, [baseToolName, input.id, input.status, input.note, input.evidence]);

  const summary = (() => {
    if (failed) return t('toolCards.autopilotGoal.callFailed');
    if (baseToolName === 'ConfigureAutopilotGoal') {
      return goal
        ? t('toolCards.autopilotGoal.goalLocked', { goal, count: milestones.length })
        : t('toolCards.autopilotGoal.goalLockedCount', { count: milestones.length });
    }
    if (updateRecord) {
      return t('toolCards.autopilotGoal.milestoneUpdate', {
        id: updateRecord.id,
        status: t(`toolCards.autopilotGoal.status.${updateRecord.status}`),
      });
    }
    return t('toolCards.autopilotGoal.callFailed');
  })();

  const hasDetail = !failed && (baseToolName === 'ConfigureAutopilotGoal' || updateRecord !== null);

  const handleToggle = () => {
    if (!hasDetail) return;
    applyExpandedState(isExpanded, !isExpanded, setIsExpanded);
  };

  return (
    <div
      ref={cardRootRef}
      className="flint-autopilot-card"
      data-openbitfun-adapter="autopilot-goal"
      data-openbitfun-part="root"
      data-openbitfun-state={isExpanded && hasDetail ? 'expanded' : 'collapsed'}
      data-testid={`autopilot-goal-card-${baseToolName}`}
    >
      <button
        type="button"
        className="flint-autopilot-card__row"
        onClick={hasDetail ? handleToggle : undefined}
        aria-expanded={isExpanded && hasDetail}
      >
        <Target size={12} className="flint-autopilot-card__lead" aria-hidden="true" />
        <span className="flint-autopilot-card__summary">{summary}</span>
        {hasDetail && (
          <span className="flint-autopilot-card__chevron" aria-hidden="true">
            {isExpanded ? '▾' : '▸'}
          </span>
        )}
      </button>

      {isExpanded && hasDetail && (
        <div className="flint-autopilot-card__detail" data-testid="autopilot-goal-card-detail">
          {baseToolName === 'ConfigureAutopilotGoal' && (
            <ul className="flint-autopilot-card__list">
              {milestones.map((milestone) => (
                <li
                  key={milestone.id}
                  className="flint-autopilot-card__item"
                  data-openbitfun-status={milestone.status}
                >
                  <MilestoneStatusIcon status={milestone.status} />
                  <span className="flint-autopilot-card__item-text">
                    <span className="flint-autopilot-card__item-title">{milestone.title}</span>
                    {(milestone.note || milestone.evidence) && (
                      <span className="flint-autopilot-card__item-note">{milestone.note ?? milestone.evidence}</span>
                    )}
                  </span>
                  <span className="flint-autopilot-card__item-status">
                    {t(`toolCards.autopilotGoal.status.${milestone.status}`)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {baseToolName === 'UpdateAutopilotMilestone' && updateRecord && (
            <div className="flint-autopilot-card__note">
              {updateRecord.note && <div className="flint-autopilot-card__note-line">{updateRecord.note}</div>}
              {updateRecord.evidence && (
                <div className="flint-autopilot-card__note-line flint-autopilot-card__note-line--evidence">
                  {updateRecord.evidence}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

AutopilotGoalToolCard.displayName = 'AutopilotGoalToolCard';
