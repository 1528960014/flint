/**
 * Scheme A — Sculpted single-line delegation capsule for Chief -> L1 assistant
 * delegations (`super_agent_dispatch` with `callerTier="chief"`).
 *
 * Displays the target assistant's real `<AssistantAvatar />` and resolved
 * display name alongside the mission title, semantic live status + timer,
 * quick session jump, and an integrated expandable detail drawer.
 */

import React, { useEffect, useId, useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, FileText } from 'lucide-react';
import { AssistantAvatar, type AssistantAvatarStatus } from '@/app/components/AssistantAvatar';
import { useI18n } from '@/infrastructure/i18n';
import type { MissionArtifact } from '@/core/super-agent/types';
import type { SubagentDealStripState } from './SubagentElementDealStrip';
import './DelegationCapsuleCard.scss';

export interface DelegationCapsuleCardProps {
  identity: string;
  assistantName: string;
  avatarPresetId?: string | null;
  avatarEmoji?: string | null;
  avatarStableKey?: string | null;
  taskTitle?: string;
  latestReport?: string;
  goal?: string;
  doneMeans?: string;
  engineLabel?: string;
  artifacts?: MissionArtifact[];
  state: SubagentDealStripState;
  statusLabel?: string;
  startedAt?: string | null;
  endedAt?: string | null;
  isTerminal: boolean;
  onOpenSession?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}

function mapStateToAvatarStatus(state: SubagentDealStripState): AssistantAvatarStatus {
  switch (state) {
    case 'running':
      return 'running';
    case 'waiting':
      return 'attention';
    case 'failed':
      return 'error';
    case 'completed':
    case 'cancelled':
    default:
      return 'idle';
  }
}

function formatClockDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(durationMs / 1000));
  if (totalSeconds >= 3600) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return `${hours}h ${minutes}m`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${Math.max(1, totalSeconds)}s`;
}

function formatSettledDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return '';
  }
  if (durationMs >= 60_000) {
    const minutes = Math.floor(durationMs / 60_000);
    const seconds = Math.round((durationMs % 60_000) / 1000);
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${Math.max(1, Math.round(durationMs / 1000))}s`;
}

function formatEngineChipLabel(engine?: string): string | undefined {
  const raw = engine?.trim();
  if (!raw) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === 'antigravity') return 'Antigravity';
  if (lower === 'freehand') return 'Freehand';
  if (lower === 'codex') return 'Codex';
  if (lower === 'claude-code' || lower === 'claude_code') return 'Claude Code';
  if (lower === 'omp') return 'OMP';
  return raw;
}

function useLiveElapsedLabel(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
  state: SubagentDealStripState,
  isTerminal: boolean,
): string | undefined {
  const startMs = useMemo(() => {
    if (!startedAt) return NaN;
    return Date.parse(startedAt);
  }, [startedAt]);

  const endMs = useMemo(() => {
    if (!endedAt) return NaN;
    return Date.parse(endedAt);
  }, [endedAt]);

  const shouldTick = !isTerminal && state === 'running' && Number.isFinite(startMs);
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

  if (!Number.isFinite(startMs)) {
    return undefined;
  }
  if (isTerminal) {
    if (!Number.isFinite(endMs) || endMs < startMs) {
      return undefined;
    }
    return formatSettledDuration(endMs - startMs);
  }
  if (state === 'running') {
    return formatClockDuration(Math.max(0, nowMs - startMs));
  }
  return undefined;
}

export const DelegationCapsuleCard: React.FC<DelegationCapsuleCardProps> = ({
  identity,
  assistantName,
  avatarPresetId,
  avatarEmoji,
  avatarStableKey,
  taskTitle,
  latestReport,
  goal,
  doneMeans,
  engineLabel,
  artifacts,
  state,
  statusLabel,
  startedAt,
  endedAt,
  isTerminal,
  onOpenSession,
  className = '',
}) => {
  const { t } = useI18n('flow-chat');
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  const resolvedName = assistantName.trim() || t('turnCheckpoint.dealStrip.roleDelegation');
  const resolvedTitle = taskTitle?.trim() || '';
  const resolvedLatest = latestReport?.trim() || '';
  const resolvedGoal = goal?.trim() || '';
  const resolvedDoneMeans = doneMeans?.trim() || '';
  const displayEngine = formatEngineChipLabel(engineLabel);

  const fallbackStateLabels: Record<SubagentDealStripState, string> = {
    running: t('turnCheckpoint.dealStrip.stateRunning'),
    waiting: t('turnCheckpoint.dealStrip.stateWaiting'),
    completed: t('turnCheckpoint.dealStrip.stateCompleted'),
    failed: t('turnCheckpoint.dealStrip.stateFailed'),
    cancelled: t('turnCheckpoint.dealStrip.stateCancelled'),
  };
  const resolvedStatus = statusLabel?.trim() || fallbackStateLabels[state];
  const elapsedLabel = useLiveElapsedLabel(startedAt, endedAt, state, isTerminal);

  const showGoal = Boolean(
    resolvedGoal
      && resolvedGoal !== resolvedLatest
      && resolvedGoal !== resolvedTitle,
  );
  const showDoneMeans = Boolean(
    resolvedDoneMeans
      && resolvedDoneMeans !== resolvedGoal
      && resolvedDoneMeans !== resolvedLatest,
  );
  const visibleArtifacts = artifacts && artifacts.length > 0 ? artifacts : [];
  const hasDrawerDetails = Boolean(
    resolvedLatest
      || showGoal
      || showDoneMeans
      || displayEngine
      || visibleArtifacts.length > 0
      || onOpenSession,
  );

  const jumpTooltip = t('turnCheckpoint.dealStrip.openAssistantSessionTooltip', {
    name: resolvedName,
  });
  const openButtonText = t('turnCheckpoint.dealStrip.openAssistantSession', {
    name: resolvedName,
  });

  const isRunning = state === 'running';
  const avatarStatus = mapStateToAvatarStatus(state);

  return (
    <div
      className={`flint-delegation-capsule ${expanded ? 'is-expanded' : ''} ${className}`.trim()}
      data-openbitfun-component="subagent-element-deal-strip"
      data-openbitfun-part="root"
      data-delegation-capsule="true"
      data-state={state}
      data-delegation-id={identity}
    >
      <div className="flint-delegation-capsule__header">
        <button
          type="button"
          className="flint-delegation-capsule__summary"
          data-openbitfun-component="subagent-element-deal-strip"
          data-openbitfun-part="summary"
          aria-expanded={expanded}
          aria-controls={hasDrawerDetails ? detailsId : undefined}
          onClick={() => {
            if (hasDrawerDetails) {
              setExpanded((current) => !current);
            }
          }}
        >
          <span
            className={`flint-delegation-capsule__avatar ${isRunning ? 'is-running' : ''}`}
            aria-hidden="true"
          >
            <AssistantAvatar
              presetId={avatarPresetId}
              emoji={avatarEmoji}
              stableKey={avatarStableKey ?? identity}
              name={resolvedName}
              size={24}
              status={avatarStatus}
              animate={state === 'running' || state === 'waiting'}
              decorative
            />
            {isRunning && <span className="flint-delegation-capsule__avatar-ring" />}
          </span>

          <span className="flint-delegation-capsule__name">{resolvedName}</span>

          {resolvedTitle && (
            <>
              <span className="flint-delegation-capsule__sep" aria-hidden="true">·</span>
              <span className="flint-delegation-capsule__task" title={resolvedTitle}>
                {resolvedTitle}
              </span>
            </>
          )}

          <span className="flint-delegation-capsule__right">
            <span
              className="flint-delegation-capsule__status"
              data-openbitfun-component="subagent-element-deal-strip"
              data-openbitfun-part="status"
              data-state={state}
              aria-live={isRunning ? 'polite' : 'off'}
            >
              <span
                className="flint-delegation-capsule__status-dot"
                data-state={state}
                aria-hidden="true"
              />
              <span>{resolvedStatus}</span>
            </span>

            {elapsedLabel && (
              <span className="flint-delegation-capsule__elapsed">{elapsedLabel}</span>
            )}
          </span>
        </button>

        <span className="flint-delegation-capsule__actions">
          {onOpenSession && (
            <button
              type="button"
              className="flint-delegation-capsule__jump"
              data-testid="delegation-capsule-open"
              aria-label={jumpTooltip}
              title={jumpTooltip}
              onClick={onOpenSession}
            >
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
          {hasDrawerDetails && (
            <button
              type="button"
              className="flint-delegation-capsule__toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              aria-label={resolvedTitle || resolvedName}
              onClick={() => setExpanded((current) => !current)}
            >
              <ChevronDown
                className="flint-delegation-capsule__chevron"
                data-expanded={expanded ? 'true' : 'false'}
                size={13}
                aria-hidden="true"
              />
            </button>
          )}
        </span>
      </div>

      {expanded && hasDrawerDetails && (
        <div
          id={detailsId}
          className="flint-delegation-capsule__drawer"
          data-openbitfun-component="subagent-element-deal-strip"
          data-openbitfun-part="details"
        >
          {(resolvedLatest || showGoal || showDoneMeans) && (
            <div className="flint-delegation-capsule__kv-list">
              {resolvedLatest && (
                <div className="flint-delegation-capsule__kv">
                  <span className="flint-delegation-capsule__kv-label">
                    {state === 'failed'
                      ? t('turnCheckpoint.dealStrip.delegationError')
                      : t('turnCheckpoint.dealStrip.delegationLatest')}
                  </span>
                  <span
                    className={`flint-delegation-capsule__kv-value ${
                      state === 'failed' ? 'is-error' : 'is-emphasis'
                    }`}
                  >
                    {resolvedLatest}
                  </span>
                </div>
              )}

              {showGoal && (
                <div className="flint-delegation-capsule__kv">
                  <span className="flint-delegation-capsule__kv-label">
                    {t('turnCheckpoint.dealStrip.delegationGoal')}
                  </span>
                  <span className="flint-delegation-capsule__kv-value">
                    {resolvedGoal}
                  </span>
                </div>
              )}

              {showDoneMeans && (
                <div className="flint-delegation-capsule__kv">
                  <span className="flint-delegation-capsule__kv-label">
                    {t('turnCheckpoint.dealStrip.delegationDoneMeans')}
                  </span>
                  <span className="flint-delegation-capsule__kv-value">
                    {resolvedDoneMeans}
                  </span>
                </div>
              )}
            </div>
          )}

          {(displayEngine || visibleArtifacts.length > 0 || onOpenSession) && (
            <div className="flint-delegation-capsule__footer">
              <div className="flint-delegation-capsule__meta">
                {displayEngine && (
                  <span className="flint-delegation-capsule__chip" title={displayEngine}>
                    {displayEngine}
                  </span>
                )}
                {visibleArtifacts.map((artifact) => (
                  <span
                    key={artifact.id}
                    className="flint-delegation-capsule__artifact"
                    title={artifact.path || artifact.url || artifact.title}
                  >
                    <FileText size={11} aria-hidden="true" />
                    <span>{artifact.title}</span>
                  </span>
                ))}
              </div>

              {onOpenSession && (
                <button
                  type="button"
                  className="flint-delegation-capsule__open-btn"
                  data-testid="delegation-capsule-open-drawer"
                  onClick={onOpenSession}
                >
                  <span>{openButtonText}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

DelegationCapsuleCard.displayName = 'DelegationCapsuleCard';
