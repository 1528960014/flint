import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { resolveLegacySessionWorkspace } from '@/infrastructure/api/service-api/legacyWorkspaceCompatibility';
import { OverflowText,
  Button,
  Checkbox,
  Icon,
  ScrollArea,
  Spinner,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
} from '@openbitfun/ui';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Archive } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { sessionAPI } from '@/infrastructure/api/service-api/SessionAPI';
import type { SessionMetadata } from '@/shared/types/session-history';
import { externalHistoryFromMetadata } from '@/flow_chat/utils/externalHistory';
import { sessionBelongsToWorkspaceNavRow, compareSessionMetadataForDisplay } from '@/flow_chat/utils/sessionOrdering';
import { deriveSessionRelationshipFromMetadata, resolveSessionRelationship } from '@/flow_chat/utils/sessionMetadata';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { notificationService } from '@/shared/notification-system';
import { useSuperAgentStore } from '@/core/super-agent/useSuperAgentStore';
import { createLogger } from '@/shared/utils/logger';
import './WorkspaceSessionBatchModal.scss';

interface WorkspaceSessionBatchModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Authoritative workspace scope; every load and mutation is keyed by it. */
  workspaceId: string;
  workspaceLabel: string;
}

type BatchActionKind = 'archive' | 'delete' | null;

interface SessionBatchItem {
  metadata: SessionMetadata;
  parentSessionId?: string | null;
  displayAsChild: boolean;
}

const log = createLogger('WorkspaceSessionBatchModal');
const DELEGATION_SESSION_PREFIX = 'flint-delegation-';

function isDelegationSession(metadata: SessionMetadata): boolean {
  return metadata.sessionId.startsWith(DELEGATION_SESSION_PREFIX);
}

function isSessionRunning(
  metadata: SessionMetadata,
  activeDelegationIds: ReadonlySet<string>,
): boolean {
  return metadata.lastTurn?.status === 'inprogress'
    || activeDelegationIds.has(metadata.sessionId);
}

function collectLiveActiveDelegationIds(
  activeDelegations: ReadonlyArray<{ sessionId?: string | null; status?: string }> | undefined,
  overviewDelegations?: ReadonlyArray<{ sessionId?: string | null; status?: string }>,
): Set<string> {
  const ids = new Set<string>();
  const addIfActive = (row: { sessionId?: string | null; status?: string }) => {
    if (!row.sessionId) return;
    if (!row.status || row.status === 'starting' || row.status === 'running' || row.status === 'waiting') {
      ids.add(row.sessionId);
    }
  };
  activeDelegations?.forEach(addIfActive);
  overviewDelegations?.forEach(addIfActive);
  return ids;
}

function buildChildrenByParent(sessions: SessionBatchItem[]): Map<string, string[]> {
  const childrenByParent = new Map<string, string[]>();
  sessions.forEach(session => {
    if (session.parentSessionId) {
      const siblings = childrenByParent.get(session.parentSessionId) || [];
      siblings.push(session.metadata.sessionId);
      childrenByParent.set(session.parentSessionId, siblings);
    }
  });
  return childrenByParent;
}

function collectSubtreeIds(rootId: string, childrenByParent: ReadonlyMap<string, string[]>): string[] {
  const visited = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const children = childrenByParent.get(current) || [];
    children.forEach(childId => stack.push(childId));
  }
  return Array.from(visited);
}

function subtreeHasRunningSession(
  rootId: string,
  sessionById: ReadonlyMap<string, SessionMetadata>,
  childrenByParent: ReadonlyMap<string, string[]>,
  activeDelegationIds: ReadonlySet<string>,
): boolean {
  return collectSubtreeIds(rootId, childrenByParent).some(id => {
    const meta = sessionById.get(id);
    return meta ? isSessionRunning(meta, activeDelegationIds) : activeDelegationIds.has(id);
  });
}

type SessionPresentation = 'project' | 'assistant';

function resolveSessionPresentation(agentType: string | undefined): SessionPresentation {
  const normalized = agentType?.trim().toLowerCase() ?? '';
  if (normalized === 'claw') {
    return 'assistant';
  }
  return 'project';
}

function buildSessionBatchItems(sessions: SessionMetadata[]): SessionBatchItem[] {
  const sortedSessions = [...sessions].sort(compareSessionMetadataForDisplay);
  const knownIds = new Set(sortedSessions.map(session => session.sessionId));
  return sortedSessions.map(metadata => {
    const relationship = resolveSessionRelationship(deriveSessionRelationshipFromMetadata(metadata));
    return {
      metadata,
      parentSessionId: relationship.parentSessionId,
      displayAsChild: Boolean(relationship.parentSessionId && knownIds.has(relationship.parentSessionId)),
    };
  });
}

function getDeletionPlan(selectedIds: Set<string>, sessions: SessionBatchItem[]): { rootIds: string[]; allIds: string[] } {
  const parentById = new Map<string, string | null | undefined>();
  const childrenByParent = new Map<string, string[]>();

  sessions.forEach(session => {
    const sessionId = session.metadata.sessionId;
    parentById.set(sessionId, session.parentSessionId);
    if (session.parentSessionId) {
      const siblings = childrenByParent.get(session.parentSessionId) || [];
      siblings.push(sessionId);
      childrenByParent.set(session.parentSessionId, siblings);
    }
  });

  const rootIds = Array.from(selectedIds).filter(sessionId => {
    let cursor = parentById.get(sessionId);
    while (cursor) {
      if (selectedIds.has(cursor)) {
        return false;
      }
      cursor = parentById.get(cursor);
    }
    return true;
  });

  const allIds = new Set<string>();
  const stack = [...rootIds];
  while (stack.length > 0) {
    const sessionId = stack.pop()!;
    if (allIds.has(sessionId)) {
      continue;
    }
    allIds.add(sessionId);
    const children = childrenByParent.get(sessionId) || [];
    children.forEach(childId => stack.push(childId));
  }

  return {
    rootIds,
    allIds: Array.from(allIds),
  };
}

function normalizeWorkspaceSessionMetadata(
  metadataList: SessionMetadata[],
  workspaceId: string,
): SessionMetadata[] {
  const openedWorkspaces = [...workspaceManager.getState().openedWorkspaces.values()];
  return metadataList
    .map(metadata => ({
      ...metadata,
      workspaceId: metadata.workspaceId ?? resolveLegacySessionWorkspace(metadata, openedWorkspaces)?.id,
    }))
    .filter(metadata => sessionBelongsToWorkspaceNavRow(metadata, workspaceId));
}

function isVisibleInBatchList(metadata: SessionMetadata): boolean {
  if (metadata.status === 'archived') {
    return false;
  }
  const relationship = resolveSessionRelationship(deriveSessionRelationshipFromMetadata(metadata));
  return !relationship.isSubagent;
}

const WorkspaceSessionBatchModal: React.FC<WorkspaceSessionBatchModalProps> = ({
  isOpen,
  onClose,
  workspaceId,
  workspaceLabel,
}) => {
  const { t, formatDate, formatRelativeTime } = useI18n('common');
  const activeDelegations = useSuperAgentStore(state => state.activeDelegations);
  const overviewDelegations = useSuperAgentStore(state => state.overview?.delegations);
  const activeDelegationSessionIds = useMemo(
    () => collectLiveActiveDelegationIds(activeDelegations, overviewDelegations),
    [activeDelegations, overviewDelegations]
  );
  // Display-only projection of the workspace root; never used to select data.
  const workspacePath = workspaceManager.getState().openedWorkspaces.get(workspaceId)?.rootPath ?? '';
  // Complete workspace bucket (including archived and subagent children) so subtree
  // confirmation sets and liveness checks match the host's `delete_session_subtree` graph.
  const [allWorkspaceSessions, setAllWorkspaceSessions] = useState<SessionBatchItem[]>([]);
  const [sessions, setSessions] = useState<SessionBatchItem[]>([]);
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set());
  const [isLoading, setIsLoading] = useState(false);
  const [actionKind, setActionKind] = useState<BatchActionKind>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const loadSessions = useCallback(async () => {
    setIsLoading(true);
    setLoadFailed(false);
    try {
      const metadataList = await sessionAPI.listSessions(
        workspaceId
      );
      const workspaceMetadata = normalizeWorkspaceSessionMetadata(metadataList, workspaceId);
      const visibleMetadata = workspaceMetadata.filter(isVisibleInBatchList);
      setAllWorkspaceSessions(buildSessionBatchItems(workspaceMetadata));
      setSessions(buildSessionBatchItems(visibleMetadata));
      setSelectedSessionIds(new Set());
    } catch (error) {
      log.error('Failed to load workspace sessions for batch management', { error, workspaceId });
      setLoadFailed(true);
    } finally {
      setIsLoading(false);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (!isOpen) {
      setSelectedSessionIds(new Set());
      setActionKind(null);
      setLoadFailed(false);
      return;
    }
    void loadSessions();
  }, [isOpen, loadSessions]);

  const sessionById = useMemo(
    () => new Map(allWorkspaceSessions.map(item => [item.metadata.sessionId, item.metadata])),
    [allWorkspaceSessions]
  );
  const childrenByParent = useMemo(
    () => buildChildrenByParent(allWorkspaceSessions),
    [allWorkspaceSessions]
  );
  const protectedRunningIds = useMemo(() => {
    const blocked = new Set<string>();
    for (const item of sessions) {
      const sid = item.metadata.sessionId;
      if (subtreeHasRunningSession(sid, sessionById, childrenByParent, activeDelegationSessionIds)) {
        blocked.add(sid);
      }
    }
    return blocked;
  }, [activeDelegationSessionIds, childrenByParent, sessionById, sessions]);

  const selectableSessionIds = useMemo(
    () => sessions
      .filter(session => !protectedRunningIds.has(session.metadata.sessionId))
      .map(session => session.metadata.sessionId),
    [protectedRunningIds, sessions]
  );
  const completedDelegationIds = useMemo(
    () => sessions
      .filter(session =>
        isDelegationSession(session.metadata)
        && !protectedRunningIds.has(session.metadata.sessionId)
      )
      .map(session => session.metadata.sessionId),
    [protectedRunningIds, sessions]
  );
  const selectedCount = selectedSessionIds.size;
  const allSelected = selectableSessionIds.length > 0
    && selectableSessionIds.every(sessionId => selectedSessionIds.has(sessionId));
  const partiallySelected = selectedCount > 0 && !allSelected;
  const isBusy = isLoading || actionKind !== null;
  const hasSessions = sessions.length > 0;
  const canSelectSessions = selectableSessionIds.length > 0 && !isBusy && !loadFailed;

  const toggleSessionSelection = useCallback((sessionId: string) => {
    if (!selectableSessionIds.includes(sessionId)) {
      return;
    }
    setSelectedSessionIds(prev => {
      const next = new Set(prev);
      if (next.has(sessionId)) {
        next.delete(sessionId);
      } else {
        next.add(sessionId);
      }
      return next;
    });
  }, [selectableSessionIds]);

  const handleToggleSelectAll = useCallback(() => {
    setSelectedSessionIds(prev => {
      if (selectableSessionIds.length > 0 && selectableSessionIds.every(id => prev.has(id))) {
        return new Set();
      }
      return new Set(selectableSessionIds);
    });
  }, [selectableSessionIds]);

  const handleInvertSelection = useCallback(() => {
    setSelectedSessionIds(prev => new Set(selectableSessionIds.filter(sessionId => !prev.has(sessionId))));
  }, [selectableSessionIds]);

  const handleSelectCompletedDelegations = useCallback(() => {
    setSelectedSessionIds(new Set(completedDelegationIds));
  }, [completedDelegationIds]);

  const refreshWorkspaceSessions = useCallback(async () => {
    await flowChatManager.refreshWorkspaceSessions({ id: workspaceId });
  }, [workspaceId]);

  const handleArchiveSelected = useCallback(async () => {
    if (selectedCount === 0) {
      return;
    }

    const rawSelectedIds = Array.from(selectedSessionIds);
    const liveState = useSuperAgentStore.getState();
    const liveActiveIds = collectLiveActiveDelegationIds(
      liveState.activeDelegations,
      liveState.overview?.delegations,
    );
    const selectedIds: string[] = [];
    let skippedActiveCount = 0;
    for (const sessionId of rawSelectedIds) {
      if (subtreeHasRunningSession(sessionId, sessionById, childrenByParent, liveActiveIds)) {
        skippedActiveCount += 1;
        continue;
      }
      selectedIds.push(sessionId);
    }
    if (selectedIds.length === 0) {
      if (skippedActiveCount > 0) {
        notificationService.success(
          t('nav.sessions.archivedWithSkipped', { count: 0, skipped: skippedActiveCount }),
          { duration: 3500 },
        );
      }
      return;
    }

    setActionKind('archive');
    try {
      const results = await Promise.allSettled(
        selectedIds.map(sessionId => sessionAPI.archiveSession(sessionId, workspaceId))
      );
      let successCount = 0;
      let failedCount = 0;
      for (const result of results) {
        if (result.status === 'fulfilled') {
          successCount += 1;
        } else {
          const message = result.reason instanceof Error
            ? result.reason.message
            : String(result.reason ?? '');
          if (/active running session|active session|still running/i.test(message)) {
            skippedActiveCount += 1;
          } else {
            failedCount += 1;
          }
        }
      }
      if (successCount > 0) {
        await refreshWorkspaceSessions();
        window.dispatchEvent(new CustomEvent('openbitfun:session-archived'));
        notificationService.success(
          skippedActiveCount > 0
            ? t('nav.sessions.archivedWithSkipped', { count: successCount, skipped: skippedActiveCount })
            : t('nav.sessions.archivedAll', { count: successCount }),
          { duration: 3000 },
        );
      } else if (skippedActiveCount > 0) {
        notificationService.success(
          t('nav.sessions.archivedWithSkipped', { count: 0, skipped: skippedActiveCount }),
          { duration: 3500 },
        );
      }
      if (failedCount > 0) {
        notificationService.error(t('nav.sessions.bulkArchiveFailed'), { duration: 4000 });
      }
      await loadSessions();
    } catch (error) {
      log.error('Failed to archive selected sessions', { error, workspaceId });
      notificationService.error(t('nav.sessions.bulkArchiveFailed'), { duration: 4000 });
    } finally {
      setActionKind(null);
    }
  }, [
    childrenByParent,
    loadSessions,
    refreshWorkspaceSessions,
    selectedCount,
    selectedSessionIds,
    sessionById,
    t,
    workspaceId,
  ]);

  const handleDeleteSelected = useCallback(async () => {
    if (selectedCount === 0) {
      return;
    }
    // Pre-confirm guard: exclude any selected root whose subtree currently contains
    // a running/waiting session before showing the destructive confirm dialog.
    const preState = useSuperAgentStore.getState();
    const preLiveActiveIds = collectLiveActiveDelegationIds(
      preState.activeDelegations,
      preState.overview?.delegations,
    );
    const initialPlan = getDeletionPlan(selectedSessionIds, allWorkspaceSessions);
    let skippedActiveSubtreeCount = 0;
    const preEligibleRoots: string[] = [];
    for (const rootId of initialPlan.rootIds) {
      if (subtreeHasRunningSession(rootId, sessionById, childrenByParent, preLiveActiveIds)) {
        skippedActiveSubtreeCount += 1;
        continue;
      }
      preEligibleRoots.push(rootId);
    }
    if (preEligibleRoots.length === 0) {
      if (skippedActiveSubtreeCount > 0) {
        notificationService.success(
          t('nav.sessions.deletedWithSkippedActive', { count: 0, skipped: skippedActiveSubtreeCount }),
          { duration: 3500 },
        );
      }
      return;
    }
    const eligiblePlan = getDeletionPlan(new Set(preEligibleRoots), allWorkspaceSessions);
    const confirmedSubtreeByRoot = new Map<string, string[]>();
    for (const rootId of eligiblePlan.rootIds) {
      confirmedSubtreeByRoot.set(rootId, getDeletionPlan(new Set([rootId]), allWorkspaceSessions).allIds);
    }
    const cascadeChildCount = eligiblePlan.allIds.filter(id => !selectedSessionIds.has(id)).length;
    const eligibleCount = eligiblePlan.allIds.length;
    const sourceCount = allWorkspaceSessions.filter(item => eligiblePlan.allIds.includes(item.metadata.sessionId)
      && externalHistoryFromMetadata(item.metadata.customMetadata)).length;
    const onlySources = sourceCount === eligibleCount;
    const baseConfirmMessage = onlySources
      ? t('nav.sessions.bulkRemoveSourceConfirmMessage', { count: eligibleCount })
      : t('nav.sessions.bulkDeleteConfirmMessage', { count: eligibleCount })
        + (sourceCount ? ` ${t('nav.sessions.removeSourceExplanation')}` : '');
    const confirmMessage = cascadeChildCount > 0
      ? `${baseConfirmMessage} ${t('nav.sessions.bulkDeleteCascadeNotice', { count: cascadeChildCount })}`
      : baseConfirmMessage;
    const confirmed = await confirmDanger(
      onlySources ? t('nav.sessions.bulkRemoveSourceConfirmTitle') : t('nav.sessions.bulkDeleteConfirmTitle'),
      confirmMessage,
      { confirmText: onlySources ? t('nav.sessions.removeSelected') : t('nav.sessions.deleteSelected') },
    );
    if (!confirmed) {
      return;
    }

    setActionKind('delete');
    try {
      // Post-confirm race defense: re-read fresh metadata and live Super-Agent
      // active delegations. If re-reading fails, ABORT immediately — never fall
      // back to a stale pre-confirm snapshot for destructive deletion.
      const postState = useSuperAgentStore.getState();
      const postLiveActiveIds = collectLiveActiveDelegationIds(
        postState.activeDelegations,
        postState.overview?.delegations,
      );
      let freshSessions: SessionBatchItem[];
      try {
        const freshMetadataList = await sessionAPI.listSessions(workspaceId);
        const freshWorkspaceMetadata = normalizeWorkspaceSessionMetadata(freshMetadataList, workspaceId);
        freshSessions = buildSessionBatchItems(freshWorkspaceMetadata);
      } catch (refreshError) {
        log.error('Failed to re-fetch session list before delete; aborting destructive deletion', {
          error: refreshError,
          workspaceId,
        });
        notificationService.error(t('nav.sessions.bulkDeleteRefreshFailed'), { duration: 4000 });
        return;
      }
      const freshById = new Map(freshSessions.map(item => [item.metadata.sessionId, item.metadata]));
      const freshChildrenByParent = buildChildrenByParent(freshSessions);

      const deletedIds = new Set<string>();
      let expandedSubtreeCount = 0;
      let failedRootCount = 0;

      for (const rootId of eligiblePlan.rootIds) {
        if (subtreeHasRunningSession(rootId, freshById, freshChildrenByParent, postLiveActiveIds)) {
          skippedActiveSubtreeCount += 1;
          continue;
        }
        const confirmedSubtreeIds = confirmedSubtreeByRoot.get(rootId) ?? [rootId];
        const confirmedSet = new Set(confirmedSubtreeIds);
        const freshSubtreeIds = getDeletionPlan(new Set([rootId]), freshSessions).allIds;
        if (freshSubtreeIds.some(id => !confirmedSet.has(id))) {
          expandedSubtreeCount += 1;
          continue;
        }
        try {
          const result = await sessionAPI.deleteSessionSubtree(rootId, workspaceId, confirmedSubtreeIds);
          for (const id of result.deletedIds) {
            deletedIds.add(id);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error ?? '');
          if (/active running session|active child session|active session|still running/i.test(message)) {
            skippedActiveSubtreeCount += 1;
          } else if (/expanded since confirmation/i.test(message)) {
            expandedSubtreeCount += 1;
          } else {
            failedRootCount += 1;
            log.error('Failed to delete selected root session', {
              error,
              rootSessionId: rootId,
              workspaceId,
            });
          }
        }
      }

      if (deletedIds.size > 0) {
        await refreshWorkspaceSessions();
        notificationService.success(
          skippedActiveSubtreeCount > 0
            ? t('nav.sessions.deletedWithSkippedActive', { count: deletedIds.size, skipped: skippedActiveSubtreeCount })
            : t(sourceCount ? 'nav.sessions.removedSelected' : 'nav.sessions.deletedSelected', { count: deletedIds.size }),
          { duration: 3000 },
        );
      } else if (skippedActiveSubtreeCount > 0) {
        notificationService.success(
          t('nav.sessions.deletedWithSkippedActive', { count: 0, skipped: skippedActiveSubtreeCount }),
          { duration: 3500 },
        );
      }
      if (expandedSubtreeCount > 0) {
        notificationService.error(t('nav.sessions.bulkDeleteSubtreeExpanded'), { duration: 4000 });
      }
      if (failedRootCount > 0) {
        notificationService.error(t('nav.sessions.bulkDeleteFailed'), { duration: 4000 });
      }
      await loadSessions();
    } catch (error) {
      log.error('Failed to delete selected sessions', { error, workspaceId });
      notificationService.error(t('nav.sessions.bulkDeleteFailed'), { duration: 4000 });
    } finally {
      setActionKind(null);
    }
  }, [
    allWorkspaceSessions,
    childrenByParent,
    loadSessions,
    refreshWorkspaceSessions,
    selectedCount,
    selectedSessionIds,
    sessionById,
    t,
    workspaceId,
  ]);

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isBusy) onClose();
      }}
      size="xl"
      className="workspace-session-batch-modal__dialog"
      closeOnEscape={!isBusy}
      closeOnPointerOutside={!isBusy}
    >
      <DialogHeader>
        <DialogHeading>
          <DialogTitle>{t('nav.sessions.manage')}</DialogTitle>
          <DialogDescription>{t('nav.sessions.batchManageDescription')}</DialogDescription>
        </DialogHeading>
        <DialogClose disabled={isBusy} />
      </DialogHeader>
      <DialogBody inset="none" className="workspace-session-batch-modal__body">
        <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="root" className="workspace-session-batch-modal">
          <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="hero" className="workspace-session-batch-modal__context">
            <Icon name="folder" size="sm" />
            <OverflowText className="workspace-session-batch-modal__workspace" title={workspacePath}>
              {workspaceLabel}
            </OverflowText>
          </div>

          <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="toolbar" className="workspace-session-batch-modal__toolbar">
            <div className="workspace-session-batch-modal__toolbar-main">
              <Checkbox
                checked={allSelected}
                indeterminate={partiallySelected}
                onChange={() => { handleToggleSelectAll(); }}
                disabled={!canSelectSessions}
                label={t('actions.selectAll')}
              />
              <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="toolbarActions" className="workspace-session-batch-modal__toolbar-actions">
                <Button
                  type="button"
                  variant="text"
                  size="sm"
                  onClick={handleInvertSelection}
                  disabled={!canSelectSessions}
                >
                  {t('actions.invertSelection')}
                </Button>
                {completedDelegationIds.length > 0 && (
                  <Button
                    type="button"
                    variant="text"
                    size="sm"
                    onClick={handleSelectCompletedDelegations}
                    disabled={!canSelectSessions}
                  >
                    {t('nav.sessions.selectCompletedDelegations', { count: completedDelegationIds.length })}
                  </Button>
                )}
              </div>
            </div>
            <div
              data-openbitfun-component="workspace-session-batch-modal"
              data-openbitfun-part="summary"
              className="workspace-session-batch-modal__summary"
              role="status"
              aria-atomic="true"
            >
              {!isLoading && !loadFailed && hasSessions
                ? t('nav.sessions.batchSelectionSummary', { count: selectedCount, total: sessions.length })
                : null}
            </div>
          </div>

          <ScrollArea
            data-openbitfun-component="workspace-session-batch-modal"
            data-openbitfun-part="list"
            className="workspace-session-batch-modal__list"
            aria-busy={isLoading}
          >
            {isLoading ? (
              <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="state" data-openbitfun-state="loading" className="workspace-session-batch-modal__state" role="status">
                <Spinner size="sm" />
                <span>{t('nav.sessions.loading')}</span>
              </div>
            ) : loadFailed ? (
              <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="state" data-openbitfun-state="error" className="workspace-session-batch-modal__state" role="alert">
                <Icon name="info" size="md" />
                <span>{t('nav.sessions.batchLoadFailed')}</span>
                <Button type="button" variant="outline" size="sm" onClick={() => { void loadSessions(); }}>
                  {t('actions.retry')}
                </Button>
              </div>
            ) : !hasSessions ? (
              <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="state" className="workspace-session-batch-modal__state" role="status">
                <Icon name="session" size="md" />
                <span>{t('nav.sessions.noSessionsToManage')}</span>
              </div>
            ) : (
              <div role="list" aria-label={t('nav.sessions.manage')}>
                {sessions.map(({ metadata, displayAsChild }) => {
                  const isSelected = selectedSessionIds.has(metadata.sessionId);
                  const running = isSessionRunning(metadata, activeDelegationSessionIds);
                  const blockedByChild = !running && protectedRunningIds.has(metadata.sessionId);
                  const rowBlocked = running || blockedByChild;
                  const delegation = isDelegationSession(metadata);
                  const sessionPresentation = resolveSessionPresentation(metadata.agentType);
                  const sessionName = metadata.sessionName || t('nav.sessions.untitled');
                  return (
                    <div
                      data-openbitfun-component="workspace-session-batch-modal"
                      data-openbitfun-part="row"
                      data-openbitfun-state={[
                        isSelected && 'selected',
                        displayAsChild && 'child',
                        rowBlocked && 'running',
                      ].filter(Boolean).join(' ') || undefined}
                      key={metadata.sessionId}
                      role="listitem"
                      className="workspace-session-batch-modal__row"
                    >
                      <div data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="rowCheck">
                        <Checkbox
                          className="workspace-session-batch-modal__row-control"
                          checked={isSelected}
                          onChange={() => { toggleSessionSelection(metadata.sessionId); }}
                          disabled={isBusy || rowBlocked}
                          aria-label={sessionName}
                          label={
                            <span data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="rowContent" className="workspace-session-batch-modal__row-content">
                              <span className="workspace-session-batch-modal__row-icon">
                                {sessionPresentation === 'assistant'
                                  ? <Icon name="user" size="sm" />
                                  : <Icon name="session" size="sm" />}
                              </span>
                              <span className="workspace-session-batch-modal__row-head">
                                <OverflowText className="workspace-session-batch-modal__row-title" title={sessionName}>
                                  {sessionName}
                                </OverflowText>
                                {running && (
                                  <span className="workspace-session-batch-modal__row-meta">
                                    {t('nav.sessions.runningBadge')}
                                  </span>
                                )}
                                {blockedByChild && (
                                  <span className="workspace-session-batch-modal__row-meta">
                                    {t('nav.sessions.runningChildBadge')}
                                  </span>
                                )}
                                {!rowBlocked && delegation && (
                                  <span className="workspace-session-batch-modal__row-meta">
                                    {t('nav.sessions.delegationBadge')}
                                  </span>
                                )}
                                {displayAsChild && (
                                  <span className="workspace-session-batch-modal__row-meta">
                                    {t('nav.sessions.batchChildSession')}
                                  </span>
                                )}
                              </span>
                              <span
                                className="workspace-session-batch-modal__row-updated"
                                title={formatDate(metadata.lastActiveAt, {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              >
                                {formatRelativeTime(metadata.lastActiveAt)}
                              </span>
                            </span>
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </ScrollArea>
        </div>
      </DialogBody>

      <DialogFooter data-openbitfun-component="workspace-session-batch-modal" data-openbitfun-part="footer" className="workspace-session-batch-modal__footer">
        <Button
          type="button"
          variant="outline"
          tone="danger"
          onClick={() => { void handleDeleteSelected(); }}
          disabled={!canSelectSessions || selectedCount === 0}
          loading={actionKind === 'delete'}
          leadingIcon={<Icon name="delete" size="sm" />}
        >
          {t(selectedCount > 0 && sessions.filter(item => selectedSessionIds.has(item.metadata.sessionId))
            .every(item => !!externalHistoryFromMetadata(item.metadata.customMetadata))
            ? 'nav.sessions.removeSelected' : 'nav.sessions.deleteSelected')}
        </Button>
        <div className="workspace-session-batch-modal__footer-actions">
          <Button type="button" variant="fill" onClick={onClose} disabled={isBusy}>
            {t('actions.cancel')}
          </Button>
          <Button
            type="button"
            variant="primary"
            onClick={() => { void handleArchiveSelected(); }}
            disabled={!canSelectSessions || selectedCount === 0}
            loading={actionKind === 'archive'}
            leadingIcon={<Icon glyph={Archive} size="sm" />}
          >
            {t('nav.sessions.archiveSelected')}
          </Button>
        </div>
      </DialogFooter>
    </Dialog>
  );
};

export default WorkspaceSessionBatchModal;
