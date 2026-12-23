import React, { useEffect, useId, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  ChevronDown,
  Clock,
  Loader2,
  XCircle,
} from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { SubagentCharacterTile } from '@/app/scenes/agents/components/SubagentCharacterTile';
import {
  acquireSubagentRuntimeSlot,
  releaseSubagentRuntimeSlot,
  resolveSubagentCharacterFromMeta,
  subscribeSubagentCharacterAssignments,
} from '@/app/scenes/agents/components/subagentCharacterIdentity';
import type { CharacterState } from '@/shared/character-engine';
import {
  extractSubagentTaskTitle,
  formatCompactModelName,
  formatSubagentDuration,
} from '../utils/subagentCardSummary';
import './SubagentElementDealStrip.scss';

export type SubagentDealStripState =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'waiting';

export interface SubagentElementDealStripProps {
  /** Stable subagent session id. Falls back to the dispatch tool id while hydration is pending. */
  identity: string;
  /** Canonical subagent type identifier (e.g. "Explore", "CodeReview") for deterministic character mapping. */
  subagentType?: string;
  agentTypeLabel?: string;
  modelName?: string;
  description?: string;
  /** Optional concise 1-line primary task title. Derived from description when absent. */
  taskTitle?: string;
  /** Live human-readable current tool/thinking ticker while running. */
  liveActivity?: string;
  /** Concise plain-text summary preview once completed. */
  resultSnippet?: string;
  /** Concise error explanation when failed. */
  errorSummary?: string;
  /** Compact telemetry counters for bottom metadata bar. */
  stepCount?: number;
  searchCount?: number;
  readCount?: number;
  /** Optional start timestamp (ms) enabling live ticking timer while running. */
  startedAtMs?: number | null;
  /** True when this subagent is currently active in the right-side Inspector. */
  isSelected?: boolean;
  state: SubagentDealStripState;
  /** Existing localized task status. When absent the strip uses its own state label. */
  statusLabel?: string;
  /** Optional formatted elapsed duration (e.g. "12s"). */
  elapsedLabel?: string;
  /** Opens the linked subagent transcript in the aux pane when available. */
  onOpenAgent?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  openAgentLabel?: string;
  className?: string;
}

function mapDealStateToCharacterState(state: SubagentDealStripState): CharacterState {
  switch (state) {
    case 'running':
      return 'edit';
    case 'waiting':
      return 'help';
    case 'completed':
      return 'done';
    case 'failed':
    case 'cancelled':
      return 'dizzy';
    default:
      return 'idle';
  }
}

function useDealStripLabels() {
  const { t } = useI18n('flow-chat');
  return {
    fallbackRole: t('turnCheckpoint.dealStrip.roleCraft'),
    states: {
      running: t('turnCheckpoint.dealStrip.stateRunning'),
      waiting: t('turnCheckpoint.dealStrip.stateWaiting'),
      completed: t('turnCheckpoint.dealStrip.stateCompleted'),
      failed: t('turnCheckpoint.dealStrip.stateFailed'),
      cancelled: t('turnCheckpoint.dealStrip.stateCancelled'),
    } satisfies Record<SubagentDealStripState, string>,
  };
}

function useLiveSubagentElapsed(
  startedAtMs: number | null | undefined,
  state: SubagentDealStripState,
  settledElapsedLabel?: string,
): string | undefined {
  const shouldTick = state === 'running' && typeof startedAtMs === 'number' && Number.isFinite(startedAtMs);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!shouldTick) {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [shouldTick]);

  if (settledElapsedLabel) {
    return settledElapsedLabel;
  }
  if (shouldTick && typeof startedAtMs === 'number') {
    return formatSubagentDuration(Math.max(0, nowMs - startedAtMs), true);
  }
  return undefined;
}

/**
 * Scheme A — Sculpted 4-tier subagent card.
 *
 * Tier 1: Primary task title + framed pixel avatar + semantic status pill.
 * Tier 2: Secondary role label + compact model pill.
 * Tier 3: Inset live activity ticker (running) or 2-line result snippet (completed).
 * Tier 4: Tabular-nums telemetry footer + direct Inspector open affordance & brief toggle.
 */
export const SubagentElementDealStrip: React.FC<SubagentElementDealStripProps> = ({
  identity,
  subagentType,
  agentTypeLabel,
  modelName,
  description,
  taskTitle,
  liveActivity,
  resultSnippet,
  errorSummary,
  stepCount,
  searchCount,
  readCount,
  startedAtMs,
  isSelected = false,
  state,
  statusLabel,
  elapsedLabel,
  onOpenAgent,
  openAgentLabel,
  className = '',
}) => {
  const { t } = useI18n('flow-chat');
  const labels = useDealStripLabels();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const primaryType = subagentType?.trim() || agentTypeLabel?.trim() || '';
  const [character, setCharacter] = useState(() => resolveSubagentCharacterFromMeta({
    subagentType,
    agentType: agentTypeLabel,
    sessionId: identity,
  }));

  useEffect(() => {
    const slotOffset = acquireSubagentRuntimeSlot(primaryType, identity);
    const sync = () => setCharacter(resolveSubagentCharacterFromMeta({
      subagentType,
      agentType: agentTypeLabel,
      sessionId: identity,
      slotOffset,
    }));
    sync();
    const unsub = subscribeSubagentCharacterAssignments(sync);
    return () => {
      unsub();
      releaseSubagentRuntimeSlot(primaryType, identity);
    };
  }, [agentTypeLabel, identity, primaryType, subagentType]);

  const roleLabel = agentTypeLabel?.trim() || subagentType?.trim() || labels.fallbackRole;
  const resolvedTitle = useMemo(() => {
    const explicit = taskTitle?.trim();
    if (explicit) return explicit;
    return extractSubagentTaskTitle(description);
  }, [description, taskTitle]);
  const primaryHeadline = resolvedTitle || roleLabel;
  const compactModel = useMemo(() => formatCompactModelName(modelName), [modelName]);
  const resolvedStatus = statusLabel ?? labels.states[state];
  const isDispatched = state === 'running' || state === 'waiting';
  const mode = isDispatched ? 'dealing' : 'settled';
  const appearanceState = state === 'failed' || state === 'cancelled' ? `${mode} ${state}` : mode;
  const characterState = mapDealStateToCharacterState(state);
  const displayElapsed = useLiveSubagentElapsed(startedAtMs, state, elapsedLabel);

  // Tier 3 inset preview content
  const previewText = useMemo(() => {
    if (state === 'running') {
      return liveActivity?.trim() || '';
    }
    if (state === 'waiting') {
      return liveActivity?.trim()
        || t('turnCheckpoint.dealStrip.waitingForInput', { defaultValue: 'Waiting for confirmation…' });
    }
    if (state === 'failed') {
      return errorSummary?.trim() || resultSnippet?.trim() || '';
    }
    if (state === 'completed') {
      return resultSnippet?.trim() || '';
    }
    return '';
  }, [errorSummary, liveActivity, resultSnippet, state, t]);

  const telemetryParts = useMemo(() => {
    const parts: string[] = [];
    if (typeof stepCount === 'number' && stepCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricSteps', {
        count: stepCount,
        defaultValue: `${stepCount} steps`,
      }));
    }
    if (typeof searchCount === 'number' && searchCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricSearches', {
        count: searchCount,
        defaultValue: `${searchCount} searches`,
      }));
    } else if (typeof readCount === 'number' && readCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricReads', {
        count: readCount,
        defaultValue: `${readCount} reads`,
      }));
    }
    return parts;
  }, [readCount, searchCount, stepCount, t]);

  const hasDetails = Boolean(agentTypeLabel || modelName || description);
  const inspectCtaLabel = isSelected
    ? t('turnCheckpoint.dealStrip.inspecting', { defaultValue: 'Inspecting' })
    : state === 'waiting'
      ? t('turnCheckpoint.dealStrip.reviewAction', { defaultValue: 'Review' })
      : t('turnCheckpoint.dealStrip.inspectDetail', { defaultValue: 'Inspect' });

  const handleCardSurfaceClick = (event: React.MouseEvent<HTMLDivElement>) => {
    // Ignore clicks coming from nested interactive buttons.
    if ((event.target as HTMLElement).closest('button')) {
      return;
    }
    if (onOpenAgent) {
      onOpenAgent(event as unknown as React.MouseEvent<HTMLButtonElement>);
    } else if (hasDetails) {
      setExpanded((current) => !current);
    }
  };

  return (
    <div
      className={`flint-agent-deal-strip flint-agent-deal-strip--${mode} ${isSelected ? 'flint-agent-deal-strip--selected' : ''} ${className}`.trim()}
      data-openbitfun-component="subagent-element-deal-strip"
      data-openbitfun-part="root"
      data-openbitfun-state={appearanceState}
      data-mode={mode}
      data-state={state}
      data-selected={isSelected ? 'true' : undefined}
      data-character-pack={character.packId}
      data-character-index={character.characterIndex}
    >
      <div
        className={`flint-agent-deal-strip__row ${onOpenAgent ? 'flint-agent-deal-strip__row--interactive' : ''}`}
        onClick={handleCardSurfaceClick}
      >
        {/* Tier 1 & Tier 2: Avatar + Primary Headline + Status Pill + Secondary Meta */}
        <div className="flint-agent-deal-strip__header">
          <span className="flint-agent-deal-strip__avatar-frame">
            <SubagentCharacterTile
              character={character}
              state={characterState}
              animate={isDispatched}
              size={24}
              pedestal={false}
              className="flint-agent-deal-strip__tile"
            />
            {state === 'running' && (
              <span className="flint-agent-deal-strip__avatar-ring" aria-hidden="true" />
            )}
          </span>

          <div className="flint-agent-deal-strip__heading">
            <div className="flint-agent-deal-strip__headline-row">
              <span
                className="flint-agent-deal-strip__title"
                title={resolvedTitle || roleLabel}
              >
                {primaryHeadline}
              </span>
              <span
                className="flint-agent-deal-strip__status"
                data-openbitfun-component="subagent-element-deal-strip"
                data-openbitfun-part="status"
                data-state={state}
                aria-live={isDispatched ? 'polite' : 'off'}
              >
                <span className="flint-agent-deal-strip__status-dot" data-state={state} aria-hidden="true" />
                <span>{resolvedStatus}</span>
              </span>
            </div>

            <div className="flint-agent-deal-strip__identity">
              <span className="flint-agent-deal-strip__role" title={subagentType || roleLabel}>
                {roleLabel}
              </span>
              {compactModel && (
                <>
                  <span className="flint-agent-deal-strip__meta-sep" aria-hidden="true">·</span>
                  <span className="flint-agent-deal-strip__model" title={modelName}>
                    {compactModel}
                  </span>
                </>
              )}
            </div>
          </div>
        </div>

        {/* Tier 3: Live Activity Ticker / Completion Snippet / Error Well */}
        {previewText && (
          <div className="flint-agent-deal-strip__preview" data-state={state}>
            <span className="flint-agent-deal-strip__preview-icon" data-state={state} aria-hidden="true">
              {state === 'running' ? (
                <Loader2 size={12} className="flint-agent-deal-strip__spinner" />
              ) : state === 'waiting' ? (
                <Clock size={12} />
              ) : state === 'failed' ? (
                <AlertCircle size={12} />
              ) : state === 'cancelled' ? (
                <XCircle size={12} />
              ) : (
                <Check size={12} />
              )}
            </span>
            <span className="flint-agent-deal-strip__preview-text">{previewText}</span>
          </div>
        )}

        {/* Tier 4: Telemetry Footer + Inline Brief Toggle + Open Inspector CTA */}
        <div className="flint-agent-deal-strip__footer">
          <div className="flint-agent-deal-strip__telemetry">
            {telemetryParts.length > 0 && (
              <span className="flint-agent-deal-strip__metrics">
                {telemetryParts.join(' · ')}
              </span>
            )}
            {displayElapsed && (
              <span className="flint-agent-deal-strip__elapsed">{displayElapsed}</span>
            )}
          </div>

          <div className="flint-agent-deal-strip__actions">
            {hasDetails && (
              <button
                type="button"
                className="flint-agent-deal-strip__summary"
                data-openbitfun-component="subagent-element-deal-strip"
                data-openbitfun-part="summary"
                aria-expanded={expanded}
                aria-controls={detailsId}
                aria-label={t('turnCheckpoint.dealStrip.toggleDetails', { defaultValue: 'Toggle brief' })}
                title={t('turnCheckpoint.dealStrip.toggleDetails', { defaultValue: 'Toggle brief' })}
                onClick={(event) => {
                  event.stopPropagation();
                  setExpanded((current) => !current);
                }}
              >
                <ChevronDown
                  className="flint-agent-deal-strip__chevron"
                  data-expanded={expanded ? 'true' : 'false'}
                  size={12}
                  aria-hidden="true"
                />
              </button>
            )}

            {onOpenAgent && (
              <button
                type="button"
                className="flint-agent-deal-strip__open"
                data-testid="subagent-deal-strip-open"
                aria-label={openAgentLabel || t('toolCards.taskTool.openInPanel')}
                title={openAgentLabel || t('toolCards.taskTool.openInPanel')}
                onClick={onOpenAgent}
              >
                <span>{inspectCtaLabel}</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {expanded && hasDetails && (
        <div
          id={detailsId}
          className="flint-agent-deal-strip__details"
          data-openbitfun-component="subagent-element-deal-strip"
          data-openbitfun-part="details"
        >
          {agentTypeLabel && (
            <span className="flint-agent-deal-strip__detail">
              <span className="flint-agent-deal-strip__detail-label">
                {t('turnCheckpoint.dealStrip.detailType')}
              </span>
              <span className="flint-agent-deal-strip__detail-value">{agentTypeLabel}</span>
            </span>
          )}
          {modelName && (
            <span className="flint-agent-deal-strip__detail">
              <span className="flint-agent-deal-strip__detail-label">
                {t('turnCheckpoint.dealStrip.detailModel')}
              </span>
              <span className="flint-agent-deal-strip__detail-value">{modelName}</span>
            </span>
          )}
          {description && (
            <span className="flint-agent-deal-strip__description">{description}</span>
          )}
        </div>
      )}
    </div>
  );
};

SubagentElementDealStrip.displayName = 'SubagentElementDealStrip';
