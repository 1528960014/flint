import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Check, ChevronDown, Copy, FileText, ListTree, Square } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { MarkdownRenderer } from '@/infrastructure/markdown';
import { agentAPI } from '@/infrastructure/api/service-api/AgentAPI';
import { flowChatStore } from '../../store/FlowChatStore';
import type { FlowChatState, Session } from '../../types/flow-chat';
import { openBtwSessionInAuxPane } from '../../services/btwSessionPane';
import {
  deriveSubagentCardTelemetry,
  findSiblingSubagentBatch,
  findSubagentDispatchContext,
  formatCompactModelName,
  formatSubagentDuration,
  type SubagentSiblingEntry,
} from '../../utils/subagentCardSummary';
import { sessionLineageLifecycleForSession } from '../../utils/sessionLineage';
import './SubagentInspectorChrome.scss';

export type SubagentInspectorViewTab = 'summary' | 'trace';

function areSiblingListsEqual(
  a: readonly SubagentSiblingEntry[],
  b: readonly SubagentSiblingEntry[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].sessionId !== b[i].sessionId
      || a[i].title !== b[i].title
      || a[i].lifecycle !== b[i].lifecycle
    ) {
      return false;
    }
  }
  return true;
}

export function useSubagentInspectorSiblings(
  parentSessionId: string | undefined,
  childSessionId: string | undefined,
  enabled: boolean,
): SubagentSiblingEntry[] {
  const cachedRef = useRef<SubagentSiblingEntry[]>([]);
  const selectSiblings = useCallback(
    (state: FlowChatState): SubagentSiblingEntry[] => {
      if (!enabled || !parentSessionId || !childSessionId) return [];
      return findSiblingSubagentBatch(state, parentSessionId, childSessionId)?.siblings ?? [];
    },
    [childSessionId, enabled, parentSessionId],
  );
  const readSiblings = useCallback(() => {
    const next = selectSiblings(flowChatStore.getState());
    const prev = cachedRef.current;
    if (areSiblingListsEqual(prev, next)) {
      return prev;
    }
    cachedRef.current = next;
    return next;
  }, [selectSiblings]);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled || !parentSessionId || !childSessionId) return () => {};
      return typeof flowChatStore.subscribeSelector === 'function'
        ? flowChatStore.subscribeSelector(selectSiblings, () => listener(), {
            isEqual: areSiblingListsEqual,
          })
        : flowChatStore.subscribe(() => listener());
    },
    [childSessionId, enabled, parentSessionId, selectSiblings],
  );

  return useSyncExternalStore(subscribe, readSiblings, readSiblings);
}

export interface SubagentSiblingRailProps {
  parentSessionId?: string;
  activeChildSessionId: string;
  siblings: readonly SubagentSiblingEntry[];
}

export const SubagentSiblingRail: React.FC<SubagentSiblingRailProps> = ({
  parentSessionId,
  activeChildSessionId,
  siblings,
}) => {
  const { t } = useI18n('flow-chat');

  const handleSelectSibling = useCallback(
    (sibling: SubagentSiblingEntry) => {
      if (!parentSessionId || sibling.sessionId === activeChildSessionId) return;
      const parentSession = flowChatStore.getState().sessions.get(parentSessionId);
      openBtwSessionInAuxPane({
        childSessionId: sibling.sessionId,
        parentSessionId,
        workspacePath: parentSession?.workspacePath,
        sessionKind: 'subagent',
        sessionTitle: sibling.title,
        agentType: sibling.agentType,
        parentToolCallId: sibling.parentToolCallId,
        subagentType: sibling.subagentType,
        remoteConnectionId: parentSession?.remoteConnectionId,
        remoteSshHost: parentSession?.remoteSshHost,
        includeInternal: true,
      });
    },
    [activeChildSessionId, parentSessionId],
  );

  useEffect(() => {
    if (siblings.length < 2 || !parentSessionId) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || (event.key !== '[' && event.key !== ']')) return;
      const activeIndex = siblings.findIndex((item) => item.sessionId === activeChildSessionId);
      if (activeIndex < 0) return;
      event.preventDefault();
      const nextIndex = event.key === ']'
        ? (activeIndex + 1) % siblings.length
        : (activeIndex - 1 + siblings.length) % siblings.length;
      const target = siblings[nextIndex];
      if (target) handleSelectSibling(target);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeChildSessionId, handleSelectSibling, parentSessionId, siblings]);

  if (siblings.length < 2) {
    return null;
  }

  return (
    <div
      className="flint-subagent-inspector__rail"
      data-openbitfun-component="btw-session-panel"
      data-openbitfun-part="meta"
      role="tablist"
      aria-label={t('turnCheckpoint.dealStrip.siblingSwitcher', { defaultValue: 'Parallel subagents' })}
    >
      {siblings.map((sibling, index) => {
        const isActive = sibling.sessionId === activeChildSessionId;
        return (
          <button
            key={sibling.sessionId}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`flint-subagent-inspector__sibling ${isActive ? 'is-active' : ''}`}
            title={sibling.title}
            onClick={() => handleSelectSibling(sibling)}
          >
            <span
              className="flint-subagent-inspector__sibling-dot"
              data-lifecycle={sibling.lifecycle}
              aria-hidden="true"
            />
            <span className="flint-subagent-inspector__sibling-label">
              {index + 1}. {sibling.title}
            </span>
          </button>
        );
      })}
    </div>
  );
};

export interface SubagentInspectorSubheaderProps {
  parentSessionId?: string;
  childSession: Session;
  activeTab: SubagentInspectorViewTab;
  hasSummary: boolean;
  onTabChange: (tab: SubagentInspectorViewTab) => void;
}

export const SubagentInspectorSubheader: React.FC<SubagentInspectorSubheaderProps> = ({
  parentSessionId,
  childSession,
  activeTab,
  hasSummary,
  onTabChange,
}) => {
  const { t } = useI18n('flow-chat');
  const [briefExpanded, setBriefExpanded] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [copied, setCopied] = useState(false);

  const parentSession = parentSessionId
    ? flowChatStore.getState().sessions.get(parentSessionId)
    : undefined;
  const dispatchContext = useMemo(
    () => findSubagentDispatchContext(parentSession, childSession),
    [childSession, parentSession],
  );
  const telemetry = useMemo(
    () => deriveSubagentCardTelemetry(childSession, undefined, t),
    [childSession, t],
  );
  const lifecycle = sessionLineageLifecycleForSession(childSession);
  const isRunning = lifecycle === 'running' || lifecycle === 'finishing';
  const compactModel = formatCompactModelName(childSession.config?.modelName);

  const durationText = useMemo(() => {
    if (telemetry.startedAtMs && telemetry.endedAtMs && telemetry.endedAtMs >= telemetry.startedAtMs) {
      return formatSubagentDuration(telemetry.endedAtMs - telemetry.startedAtMs, false);
    }
    return '';
  }, [telemetry.endedAtMs, telemetry.startedAtMs]);

  const metricParts = useMemo(() => {
    const parts: string[] = [];
    if (compactModel) parts.push(compactModel);
    if (telemetry.stepCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricSteps', {
        count: telemetry.stepCount,
        defaultValue: `${telemetry.stepCount} steps`,
      }));
    }
    if (telemetry.searchCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricSearches', {
        count: telemetry.searchCount,
        defaultValue: `${telemetry.searchCount} searches`,
      }));
    }
    if (telemetry.readCount > 0) {
      parts.push(t('turnCheckpoint.dealStrip.metricReads', {
        count: telemetry.readCount,
        defaultValue: `${telemetry.readCount} reads`,
      }));
    }
    if (durationText) parts.push(durationText);
    return parts;
  }, [compactModel, durationText, t, telemetry.readCount, telemetry.searchCount, telemetry.stepCount]);

  const handleStop = async () => {
    if (stopping || !isRunning) return;
    setStopping(true);
    try {
      await agentAPI.cancelSession(childSession.sessionId);
    } finally {
      setStopping(false);
    }
  };

  const handleCopySummary = async () => {
    if (!telemetry.finalMarkdown) return;
    try {
      await navigator.clipboard.writeText(telemetry.finalMarkdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard write errors in restricted environments
    }
  };

  return (
    <div
      className="flint-subagent-inspector__subheader"
      data-openbitfun-component="btw-session-panel"
      data-openbitfun-part="header"
    >
      {dispatchContext.title && (
        <div
          className="flint-subagent-inspector__task-row"
          data-openbitfun-component="btw-session-panel"
          data-openbitfun-part="headerMain"
        >
          <span
            className="flint-subagent-inspector__task-title"
            data-openbitfun-component="btw-session-panel"
            data-openbitfun-part="title"
            title={dispatchContext.title}
          >
            {dispatchContext.title}
          </span>
          <div
            className="flint-subagent-inspector__task-actions"
            data-openbitfun-component="btw-session-panel"
            data-openbitfun-part="actions"
          >
            {isRunning && (
              <button
                type="button"
                className="flint-subagent-inspector__action-btn flint-subagent-inspector__action-btn--danger"
                disabled={stopping}
                onClick={() => void handleStop()}
              >
                <Square size={10} aria-hidden="true" />
                <span>{t('toolCards.taskDetailPanel.stopSubagent', { defaultValue: 'Stop' })}</span>
              </button>
            )}
            {hasSummary && (
              <button
                type="button"
                className="flint-subagent-inspector__action-btn"
                onClick={() => void handleCopySummary()}
              >
                {copied ? <Check size={11} aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
                <span>
                  {copied
                    ? t('turnCheckpoint.dealStrip.copied', { defaultValue: 'Copied' })
                    : t('turnCheckpoint.dealStrip.copySummary', { defaultValue: 'Copy summary' })}
                </span>
              </button>
            )}
          </div>
        </div>
      )}

      {metricParts.length > 0 && (
        <div className="flint-subagent-inspector__telemetry">
          {metricParts.join(' · ')}
        </div>
      )}

      {dispatchContext.prompt && (
        <button
          type="button"
          className={`flint-subagent-inspector__brief ${briefExpanded ? 'is-expanded' : ''}`}
          aria-expanded={briefExpanded}
          onClick={() => setBriefExpanded((current) => !current)}
        >
          <span className="flint-subagent-inspector__brief-label">
            {t('turnCheckpoint.dealStrip.briefLabel', { defaultValue: 'Brief' })}
          </span>
          <span className="flint-subagent-inspector__brief-text">
            {dispatchContext.prompt}
          </span>
          <ChevronDown
            size={12}
            className="flint-subagent-inspector__brief-chevron"
            data-expanded={briefExpanded ? 'true' : 'false'}
            aria-hidden="true"
          />
        </button>
      )}

      {hasSummary && (
        <div className="flint-subagent-inspector__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'summary'}
            className={`flint-subagent-inspector__tab ${activeTab === 'summary' ? 'is-active' : ''}`}
            onClick={() => onTabChange('summary')}
          >
            <FileText size={12} aria-hidden="true" />
            <span>{t('turnCheckpoint.dealStrip.tabSummary', { defaultValue: 'Summary' })}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'trace'}
            className={`flint-subagent-inspector__tab ${activeTab === 'trace' ? 'is-active' : ''}`}
            onClick={() => onTabChange('trace')}
          >
            <ListTree size={12} aria-hidden="true" />
            <span>
              {t('turnCheckpoint.dealStrip.tabTrace', { defaultValue: 'Trace' })}
              {telemetry.stepCount > 0 ? ` (${telemetry.stepCount})` : ''}
            </span>
          </button>
        </div>
      )}
    </div>
  );
};

export interface SubagentSummaryViewProps {
  markdown: string;
  onInspectTrace: () => void;
}

export const SubagentSummaryView: React.FC<SubagentSummaryViewProps> = ({
  markdown,
  onInspectTrace,
}) => {
  const { t } = useI18n('flow-chat');

  return (
    <div
      className="flint-subagent-inspector__summary-view"
      data-openbitfun-component="btw-session-panel"
      data-openbitfun-part="body"
    >
      <div className="flint-subagent-inspector__summary-card">
        <MarkdownRenderer content={markdown} />
      </div>
      <div className="flint-subagent-inspector__summary-footer">
        <button
          type="button"
          className="flint-subagent-inspector__trace-link"
          onClick={onInspectTrace}
        >
          <ListTree size={12} aria-hidden="true" />
          <span>{t('turnCheckpoint.dealStrip.viewFullTrace', { defaultValue: 'Inspect full execution trace' })}</span>
        </button>
      </div>
    </div>
  );
};
