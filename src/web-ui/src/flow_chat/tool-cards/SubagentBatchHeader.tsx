import React, { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, Check, ChevronDown, Square, Zap } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { flowChatStore } from '../store/FlowChatStore';
import type { FlowChatState, FlowItem, FlowToolItem } from '../types/flow-chat';
import { isAgentLaunchCard } from '../timeline/agentCardLayout';
import { resolveInteractionAgentSessionId } from '../tool-cards/toolInteractionModel';
import { sessionLineageLifecycleForSession } from '../utils/sessionLineage';
import { deriveSubagentCardTelemetry, formatSubagentDuration } from '../utils/subagentCardSummary';
import './SubagentBatchHeader.scss';

export interface SubagentBatchHeaderProps {
  items: readonly FlowItem[];
  parentSessionId?: string;
  collapsed: boolean;
  onToggleCollapse: () => void;
}

interface BatchProgressSnapshot {
  total: number;
  running: number;
  completed: number;
  waiting: number;
  failed: number;
  cancelled: number;
  totalSearches: number;
  totalReads: number;
  maxDurationMs: number;
  runningSessionIdsKey: string;
}

function areBatchSnapshotsEqual(a: BatchProgressSnapshot, b: BatchProgressSnapshot): boolean {
  return (
    a.total === b.total
    && a.running === b.running
    && a.completed === b.completed
    && a.waiting === b.waiting
    && a.failed === b.failed
    && a.cancelled === b.cancelled
    && a.totalSearches === b.totalSearches
    && a.totalReads === b.totalReads
    && a.maxDurationMs === b.maxDurationMs
    && a.runningSessionIdsKey === b.runningSessionIdsKey
  );
}

function selectBatchProgress(
  state: FlowChatState,
  launchItems: readonly FlowToolItem[],
  parentSessionId?: string,
): BatchProgressSnapshot {
  const parentSession = parentSessionId ? state.sessions.get(parentSessionId) : undefined;
  let running = 0;
  let completed = 0;
  let waiting = 0;
  let failed = 0;
  let cancelled = 0;
  let totalSearches = 0;
  let totalReads = 0;
  let maxDurationMs = 0;
  const runningSessionIds: string[] = [];

  for (const tool of launchItems) {
    const childSessionId = resolveInteractionAgentSessionId(tool, parentSession, {
      sessions: state.sessions,
      parentSessionId,
    });
    const childSession = childSessionId ? state.sessions.get(childSessionId) : undefined;
    const lifecycle = childSession
      ? sessionLineageLifecycleForSession(childSession)
      : undefined;

    if (lifecycle === 'running' || lifecycle === 'finishing') {
      running += 1;
      if (childSessionId) runningSessionIds.push(childSessionId);
    } else if (lifecycle === 'waiting') {
      waiting += 1;
    } else if (lifecycle === 'error') {
      failed += 1;
    } else if (lifecycle === 'cancelled') {
      cancelled += 1;
    } else if (lifecycle === 'completed') {
      completed += 1;
    } else {
      if (tool.status === 'error' || tool.toolResult?.success === false) {
        failed += 1;
      } else if (tool.status === 'cancelled' || tool.status === 'rejected') {
        cancelled += 1;
      } else if (tool.status === 'waiting' || tool.status === 'pending_confirmation') {
        waiting += 1;
      } else if (['preparing', 'streaming', 'running', 'receiving'].includes(tool.status)) {
        running += 1;
        if (childSessionId) runningSessionIds.push(childSessionId);
      } else {
        completed += 1;
      }
    }

    const telemetry = deriveSubagentCardTelemetry(childSession, tool);
    totalSearches += telemetry.searchCount;
    totalReads += telemetry.readCount;
    if (telemetry.startedAtMs && telemetry.endedAtMs && telemetry.endedAtMs >= telemetry.startedAtMs) {
      maxDurationMs = Math.max(maxDurationMs, telemetry.endedAtMs - telemetry.startedAtMs);
    }
  }

  return {
    total: launchItems.length,
    running,
    completed,
    waiting,
    failed,
    cancelled,
    totalSearches,
    totalReads,
    maxDurationMs,
    runningSessionIdsKey: runningSessionIds.join(','),
  };
}

export const SubagentBatchHeader: React.FC<SubagentBatchHeaderProps> = ({
  items,
  parentSessionId,
  collapsed,
  onToggleCollapse,
}) => {
  const { t } = useI18n('flow-chat');
  const [stoppingAll, setStoppingAll] = useState(false);

  const launchItems = React.useMemo(
    () => items.filter((item): item is FlowToolItem => isAgentLaunchCard(item)),
    [items],
  );

  const cachedRef = useRef<BatchProgressSnapshot | null>(null);
  const readSnapshot = useCallback(() => {
    const next = selectBatchProgress(flowChatStore.getState(), launchItems, parentSessionId);
    const prev = cachedRef.current;
    if (prev && areBatchSnapshotsEqual(prev, next)) {
      return prev;
    }
    cachedRef.current = next;
    return next;
  }, [launchItems, parentSessionId]);

  const subscribe = useCallback((listener: () => void) => (
    typeof flowChatStore.subscribeSelector === 'function'
      ? flowChatStore.subscribeSelector(
          (state) => selectBatchProgress(state, launchItems, parentSessionId),
          () => listener(),
          { isEqual: areBatchSnapshotsEqual },
        )
      : flowChatStore.subscribe(() => listener())
  ), [launchItems, parentSessionId]);

  const snapshot = useSyncExternalStore(subscribe, readSnapshot, readSnapshot);

  if (snapshot.total < 2) {
    return null;
  }

  const attentionCount = snapshot.waiting + snapshot.failed;
  const isRunning = snapshot.running > 0;
  const batchState = attentionCount > 0
    ? 'attention'
    : isRunning
      ? 'running'
      : 'completed';

  const progressRatio = Math.max(
    0.08,
    Math.min(1, (snapshot.completed + snapshot.cancelled + snapshot.failed + snapshot.running * 0.45) / snapshot.total),
  );

  const headline = attentionCount > 0
    ? t('turnCheckpoint.dealStrip.batchAttention', {
        attention: attentionCount,
        total: snapshot.total,
        defaultValue: `Parallel agents · ${attentionCount}/${snapshot.total} need attention`,
      })
    : isRunning
      ? t('turnCheckpoint.dealStrip.batchRunning', {
          running: snapshot.running,
          total: snapshot.total,
          defaultValue: `Parallel agents · ${snapshot.running}/${snapshot.total} running`,
        })
      : t('turnCheckpoint.dealStrip.batchCompleted', {
          count: snapshot.total,
          defaultValue: `Completed ${snapshot.total} parallel agents`,
        });

  const metricParts: string[] = [];
  if (snapshot.totalSearches > 0) {
    metricParts.push(t('turnCheckpoint.dealStrip.metricSearches', {
      count: snapshot.totalSearches,
      defaultValue: `${snapshot.totalSearches} searches`,
    }));
  }
  if (snapshot.totalReads > 0) {
    metricParts.push(t('turnCheckpoint.dealStrip.metricReads', {
      count: snapshot.totalReads,
      defaultValue: `${snapshot.totalReads} reads`,
    }));
  }
  if (!isRunning && snapshot.maxDurationMs > 0) {
    const formatted = formatSubagentDuration(snapshot.maxDurationMs, false);
    if (formatted) metricParts.push(formatted);
  }

  const runningIds = snapshot.runningSessionIdsKey
    ? snapshot.runningSessionIdsKey.split(',').filter(Boolean)
    : [];

  const handleStopAll = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (stoppingAll || runningIds.length === 0) return;
    setStoppingAll(true);
    try {
      await Promise.allSettled(runningIds.map((id) => agentAPI.cancelSession(id)));
    } finally {
      setStoppingAll(false);
    }
  };

  return (
    <div
      className="flint-subagent-batch__header-shell"
      data-openbitfun-component="subagent-element-deal-strip"
      data-openbitfun-part="group"
      data-batch-state={batchState}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      <div className="flint-subagent-batch__progress-track" aria-hidden="true">
        <div
          className="flint-subagent-batch__progress-fill"
          style={{ transform: `scaleX(${progressRatio})` }}
        />
      </div>
      <div
        className="flint-subagent-batch__header"
        data-openbitfun-component="subagent-element-deal-strip"
        data-openbitfun-part="summary"
      >
        <div className="flint-subagent-batch__header-left">
          <span
            className="flint-subagent-batch__icon"
            data-openbitfun-component="subagent-element-deal-strip"
            data-openbitfun-part="status"
            data-batch-state={batchState}
            aria-hidden="true"
          >
            {batchState === 'running' ? (
              <Zap size={12} />
            ) : batchState === 'attention' ? (
              <AlertTriangle size={12} />
            ) : (
              <Check size={12} />
            )}
          </span>
          <span className="flint-subagent-batch__title">{headline}</span>
          {metricParts.length > 0 && (
            <span className="flint-subagent-batch__meta">{metricParts.join(' · ')}</span>
          )}
        </div>
        <div
          className="flint-subagent-batch__actions"
          data-openbitfun-component="subagent-element-deal-strip"
          data-openbitfun-part="details"
        >
          {isRunning && runningIds.length > 0 && (
            <button
              type="button"
              className="flint-subagent-batch__btn flint-subagent-batch__btn--danger"
              disabled={stoppingAll}
              onClick={(event) => void handleStopAll(event)}
            >
              <Square size={10} aria-hidden="true" />
              <span>{t('turnCheckpoint.dealStrip.stopAll', { defaultValue: 'Stop all' })}</span>
            </button>
          )}
          <button
            type="button"
            className="flint-subagent-batch__btn"
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
          >
            <span>
              {collapsed
                ? t('turnCheckpoint.dealStrip.expandBatch', { defaultValue: 'Expand' })
                : t('turnCheckpoint.dealStrip.collapseBatch', { defaultValue: 'Collapse' })}
            </span>
            <ChevronDown
              size={12}
              className="flint-subagent-batch__chevron"
              data-collapsed={collapsed ? 'true' : 'false'}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>
    </div>
  );
};

SubagentBatchHeader.displayName = 'SubagentBatchHeader';
