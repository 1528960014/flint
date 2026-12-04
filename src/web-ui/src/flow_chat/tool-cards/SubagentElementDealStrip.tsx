import React, { useEffect, useId, useState } from 'react';
import { ArrowUpRight, ChevronDown } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { SubagentCharacterTile } from '@/app/scenes/agents/components/SubagentCharacterTile';
import {
  acquireSubagentRuntimeSlot,
  releaseSubagentRuntimeSlot,
  resolveSubagentCharacterFromMeta,
  subscribeSubagentCharacterAssignments,
} from '@/app/scenes/agents/components/subagentCharacterIdentity';
import type { CharacterState } from '@/shared/character-engine';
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

/**
 * L2 while a subagent is dispatched: live character state animation.
 * L1 once settled: one quiet line, static character frame, zero rAF overhead.
 * Character resolution uses the same helper as the Agents page so both surfaces match.
 */
export const SubagentElementDealStrip: React.FC<SubagentElementDealStripProps> = ({
  identity,
  subagentType,
  agentTypeLabel,
  modelName,
  description,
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
  const resolvedStatus = statusLabel ?? labels.states[state];
  const isDispatched = state === 'running' || state === 'waiting';
  const mode = isDispatched ? 'dealing' : 'settled';
  const appearanceState = state === 'failed' || state === 'cancelled' ? `${mode} ${state}` : mode;
  const characterState = mapDealStateToCharacterState(state);

  return (
    <div
      className={`flint-agent-deal-strip flint-agent-deal-strip--${mode} ${className}`.trim()}
      data-openbitfun-component="subagent-element-deal-strip"
      data-openbitfun-part="root"
      data-openbitfun-state={appearanceState}
      data-mode={mode}
      data-state={state}
      data-character-pack={character.packId}
      data-character-index={character.characterIndex}
    >
      <div className="flint-agent-deal-strip__row">
        <button
          type="button"
          className="flint-agent-deal-strip__summary"
          data-openbitfun-component="subagent-element-deal-strip"
          data-openbitfun-part="summary"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(current => !current)}
        >
          <SubagentCharacterTile
            character={character}
            state={characterState}
            animate={isDispatched}
            size={isDispatched ? 40 : 24}
            pedestal={isDispatched}
            className="flint-agent-deal-strip__tile"
          />
          {isDispatched ? (
            <span className="flint-agent-deal-strip__workstation">
              <span className="flint-agent-deal-strip__identity">
                <span className="flint-agent-deal-strip__role">{roleLabel}</span>
                <span
                  className="flint-agent-deal-strip__status"
                  data-openbitfun-component="subagent-element-deal-strip"
                  data-openbitfun-part="status"
                  data-state={state}
                  aria-live="polite"
                >
                  <span className="flint-agent-deal-strip__status-dot" data-state={state} aria-hidden="true" />
                  <span>{resolvedStatus}</span>
                </span>
              </span>
              {(modelName || elapsedLabel) ? (
                <span className="flint-agent-deal-strip__submeta">
                  {modelName && (
                    <span className="flint-agent-deal-strip__model" title={modelName}>{modelName}</span>
                  )}
                  {elapsedLabel && (
                    <span className="flint-agent-deal-strip__elapsed">{elapsedLabel}</span>
                  )}
                </span>
              ) : null}
            </span>
          ) : (
            <>
              <span className="flint-agent-deal-strip__identity">
                <span className="flint-agent-deal-strip__role">{roleLabel}</span>
                {modelName && (
                  <span className="flint-agent-deal-strip__model" title={modelName}>{modelName}</span>
                )}
              </span>
              <span
                className="flint-agent-deal-strip__status"
                data-openbitfun-component="subagent-element-deal-strip"
                data-openbitfun-part="status"
                data-state={state}
                aria-live="off"
              >
                <span className="flint-agent-deal-strip__status-dot" data-state={state} aria-hidden="true" />
                <span>{resolvedStatus}</span>
              </span>
              {elapsedLabel && (
                <span className="flint-agent-deal-strip__elapsed">{elapsedLabel}</span>
              )}
            </>
          )}
          <ChevronDown
            className="flint-agent-deal-strip__chevron"
            data-expanded={expanded ? 'true' : 'false'}
            size={12}
            aria-hidden="true"
          />
        </button>
        {onOpenAgent && (
          <button
            type="button"
            className="flint-agent-deal-strip__open"
            data-testid="subagent-deal-strip-open"
            aria-label={openAgentLabel || t('toolCards.taskTool.openInPanel')}
            title={openAgentLabel || t('toolCards.taskTool.openInPanel')}
            onClick={onOpenAgent}
          >
            <ArrowUpRight size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {expanded && (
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
