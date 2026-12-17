import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  ChevronDown,
  ChevronUp,
  GitBranch,
  Plus,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import { Button, IconButton, OverflowText, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { isDesktopRuntime } from '@/infrastructure/runtime';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { WorkspaceKind } from '@/shared/types';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { useNavSceneStore } from '@/app/stores/navSceneStore';
import { useWorkspaceResourceState } from '@/app/scenes/workspace-resources/workspaceResourceState';
import { useCanvasStore } from '@/app/components/panels/content-canvas';
import { isCanvasTabVisibleForSession } from '@/app/components/panels/content-canvas/types';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { ContentResourceScope } from '@/shared/types/contentResource';
import { useGitState } from '@/tools/git/hooks/useGitState';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import type { DialogTurn, Session } from '@/flow_chat/types/flow-chat';
import { collectChangedFilesFromItems, type ChangedFileChip } from '@/flow_chat/components/modern/TurnChangedFilesBar';
import ItemsPanel from './items/ItemsPanel';
import { InspectorChangesTab, type InspectorChangeRow } from './inspector/InspectorChangesTab';
import { InspectorFilesTab } from './inspector/InspectorFilesTab';
import { InspectorRunTab } from './inspector/InspectorRunTab';
import { expandSessionAuxPane } from './sessionPanelLayout';
import './ConductorInspector.scss';

export type { InspectorChangeRow };

const LazyBranchQuickSwitch = lazy(() =>
  import('@/tools/git/components/BranchQuickSwitch').then(module => ({ default: module.BranchQuickSwitch })),
);

type InspectorTab = 'items' | 'changes' | 'files' | 'run';

const ACTIVE_WORKER_STATUSES = new Set(['starting', 'working', 'waiting']);

const EMPTY_SESSION_CHANGED_FILES: readonly ChangedFileChip[] = Object.freeze([]);
const turnChangedFilesCache = new WeakMap<DialogTurn, readonly ChangedFileChip[]>();

function getTurnChangedFiles(turn: DialogTurn): readonly ChangedFileChip[] {
  const cached = turnChangedFilesCache.get(turn);
  if (cached) return cached;
  const items = turn.modelRounds.flatMap(round => round.items);
  const files = collectChangedFilesFromItems(items);
  turnChangedFilesCache.set(turn, files);
  return files;
}

function collectSessionChangedFiles(session: Session | undefined): {
  files: readonly ChangedFileChip[];
  signature: string;
} {
  if (!session?.dialogTurns || session.dialogTurns.length === 0) {
    return { files: EMPTY_SESSION_CHANGED_FILES, signature: '' };
  }
  const byPath = new Map<string, ChangedFileChip>();
  for (const turn of session.dialogTurns) {
    const turnFiles = getTurnChangedFiles(turn);
    for (const file of turnFiles) {
      const existing = byPath.get(file.path);
      if (existing) {
        existing.added += file.added;
        existing.removed += file.removed;
      } else {
        byPath.set(file.path, { ...file });
      }
    }
  }
  if (byPath.size === 0) {
    return { files: EMPTY_SESSION_CHANGED_FILES, signature: '' };
  }
  const files = Array.from(byPath.values());
  const signature = files.map(f => `${f.path}\0${f.added}\0${f.removed}`).join('\n');
  return { files, signature };
}

function splitDisplayPath(rawPath: string): { dir: string; name: string } {
  const normalized = rawPath.replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  if (idx < 0) return { dir: '', name: normalized };
  return {
    dir: normalized.slice(0, idx + 1),
    name: normalized.slice(idx + 1),
  };
}

export interface ConductorInspectorProps {
  workspacePath?: string;
  sessionId: string | null;
}

export const ConductorInspector: React.FC<ConductorInspectorProps> = ({
  workspacePath,
  sessionId,
}) => {
  const { t } = useI18n('components');
  const { workspace, workspaceName } = useCurrentWorkspace();
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const target = workspace && (!workspacePath || workspace.rootPath === workspacePath) ? workspace : null;
  const canOpen = Boolean(target && (target.workspaceKind !== 'remote' || target.connectionId));

  // Shared live orchestration state: items, bgJobs, workers.
  const orchestrationItems = useOrchestrationStore(state => state.items);
  const bgJobs = useOrchestrationStore(state => state.bgJobs);
  const workers = useOrchestrationStore(state => state.workers);
  const loadItems = useOrchestrationStore(state => state.loadItems);
  const loadBgJobs = useOrchestrationStore(state => state.loadBgJobs);
  const readBgJobLog = useOrchestrationStore(state => state.readBgJobLog);

  const needsYouCount = useMemo(
    () => orchestrationItems.filter(item => item.status === 'needs_you' && item.questions.length > 0).length,
    [orchestrationItems],
  );

  const [activeTab, setActiveTab] = useState<InspectorTab>(() => (needsYouCount > 0 ? 'items' : 'changes'));
  const [dockExpanded, setDockExpanded] = useState(false);

  useEffect(() => {
    const handleSelectInspectorTab = (event: Event) => {
      const detail = (event as CustomEvent<{ tab?: InspectorTab }>).detail;
      if (
        detail?.tab === 'items'
        || detail?.tab === 'changes'
        || detail?.tab === 'files'
        || detail?.tab === 'run'
      ) {
        setActiveTab(detail.tab);
      }
    };
    window.addEventListener('flint:inspector-select-tab', handleSelectInspectorTab);
    return () => window.removeEventListener('flint:inspector-select-tab', handleSelectInspectorTab);
  }, []);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [dockTailLines, setDockTailLines] = useState<string[] | null>(null);
  const branchBtnRef = useRef<HTMLButtonElement | null>(null);

  const visibleJobs = useMemo(() => bgJobs.filter(job => !job.dismissed), [bgJobs]);
  const runningJobs = useMemo(() => visibleJobs.filter(job => job.status === 'running'), [visibleJobs]);
  const activeWorkers = useMemo(() => workers.filter(worker => ACTIVE_WORKER_STATUSES.has(worker.status)), [workers]);
  const liveRunCount = runningJobs.length + activeWorkers.length;
  const latestJob = runningJobs[0] ?? visibleJobs[0] ?? null;

  useEffect(() => {
    if (!dockExpanded || !latestJob) return;
    let cancelled = false;
    void readBgJobLog(latestJob.id, 18).then(detail => {
      if (!cancelled && detail) setDockTailLines(detail.tailLines);
    });
    return () => { cancelled = true; };
  }, [dockExpanded, latestJob, readBgJobLog]);

  const lastClosed = useCanvasStore(state => state.closedTabs[0]);
  const canvasScopeKey = useCanvasStore(state => state.scopeKey);
  const reopenClosedTab = useCanvasStore(state => state.reopenClosedTab);
  const addCanvasTab = useCanvasStore(state => state.addTab);
  const lastScope = lastClosed?.tab.content.metadata?.resourceScope as ContentResourceScope | undefined;
  const canReopen = Boolean(
    lastClosed
    && canvasScopeKey === (sessionId || '__none__')
    && isCanvasTabVisibleForSession(lastClosed.tab, sessionId)
    && lastScope?.surfaceId === scope.surfaceId
    && lastScope.workspaceId === target?.id,
  );

  const isAssistantWorkspace = target?.workspaceKind === WorkspaceKind.Assistant;
  const gitTrackingEnabled = Boolean(target?.id && isDesktopRuntime() && !isAssistantWorkspace);
  const gitScope = useMemo(
    () => ({
      workspaceId: gitTrackingEnabled ? (target?.id ?? '') : '',
      rootPath: gitTrackingEnabled ? (target?.rootPath ?? '') : '',
    }),
    [gitTrackingEnabled, target?.id, target?.rootPath],
  );
  const gitState = useGitState({
    repositoryPath: gitScope,
    isActive: gitTrackingEnabled,
    refreshOnMount: gitTrackingEnabled,
    refreshOnActive: false,
    layers: ['basic', 'status'],
  });

  const sessionFilesCacheRef = useRef<{ signature: string; files: readonly ChangedFileChip[] }>({
    signature: '',
    files: EMPTY_SESSION_CHANGED_FILES,
  });
  const getSessionChangedFilesSnapshot = useCallback((): readonly ChangedFileChip[] => {
    const session = sessionId ? flowChatStore.getState().sessions.get(sessionId) : undefined;
    const { files, signature } = collectSessionChangedFiles(session);
    if (signature === sessionFilesCacheRef.current.signature) {
      return sessionFilesCacheRef.current.files;
    }
    sessionFilesCacheRef.current = { signature, files };
    return files;
  }, [sessionId]);

  const sessionChangedFiles = useSyncExternalStore(
    useCallback(
      (notify: () => void) => (sessionId
        ? flowChatStore.subscribeSelector(
            state => collectSessionChangedFiles(state.sessions.get(sessionId)).signature,
            notify,
          )
        : () => {}),
      [sessionId],
    ),
    getSessionChangedFilesSnapshot,
    getSessionChangedFilesSnapshot,
  );

  const changeRows = useMemo<InspectorChangeRow[]>(() => {
    const rows: InspectorChangeRow[] = [];
    const byPath = new Map<string, InspectorChangeRow>();

    if (!isAssistantWorkspace) {
      // 1. Staged entries
      for (const entry of gitState.staged ?? []) {
        const { dir, name } = splitDisplayPath(entry.path);
        const row: InspectorChangeRow = {
          path: entry.path,
          dir,
          name,
          status: (entry.index_status || entry.status || 'M').slice(0, 1).toUpperCase(),
          group: 'staged',
        };
        rows.push(row);
        byPath.set(entry.path, row);
      }

      // 2. Unstaged working-tree entries
      for (const entry of gitState.unstaged ?? []) {
        const { dir, name } = splitDisplayPath(entry.path);
        const row: InspectorChangeRow = {
          path: entry.path,
          dir,
          name,
          status: (entry.workdir_status || entry.status || 'M').slice(0, 1).toUpperCase(),
          group: 'unstaged',
        };
        rows.push(row);
        if (!byPath.has(entry.path)) byPath.set(entry.path, row);
      }

      // 3. Untracked new files
      for (const untrackedPath of gitState.untracked ?? []) {
        if (byPath.has(untrackedPath)) continue;
        const { dir, name } = splitDisplayPath(untrackedPath);
        const row: InspectorChangeRow = {
          path: untrackedPath,
          dir,
          name,
          status: 'A',
          group: 'untracked',
        };
        rows.push(row);
        byPath.set(untrackedPath, row);
      }
    }

    // 4. Session-modified files with line diff counts from assistant turns
    for (const file of sessionChangedFiles) {
      const existing = byPath.get(file.path);
      if (existing) {
        existing.added = (existing.added ?? 0) + file.added;
        existing.removed = (existing.removed ?? 0) + file.removed;
      } else {
        const { dir, name } = splitDisplayPath(file.path);
        const row: InspectorChangeRow = {
          path: file.path,
          dir,
          name,
          status: 'M',
          group: 'session',
          added: file.added,
          removed: file.removed,
        };
        rows.push(row);
        byPath.set(file.path, row);
      }
    }

    return rows;
  }, [isAssistantWorkspace, sessionChangedFiles, gitState.staged, gitState.unstaged, gitState.untracked]);

  const branchName = isAssistantWorkspace ? (workspaceName || 'workspace') : (gitState.currentBranch || 'main');
  const totalAdded = changeRows.reduce((sum, row) => sum + (row.added ?? 0), 0);
  const totalRemoved = changeRows.reduce((sum, row) => sum + (row.removed ?? 0), 0);
  const canSwitchBranch = Boolean(canOpen && gitTrackingEnabled);

  const browseFiles = useCallback(() => {
    if (!canOpen || !target || !scope.isCurrent()) return;
    useWorkspaceResourceState.getState().updateLayout(scope.key('workspace-resources', target.id), {
      filesCollapsed: false,
      fileView: 'tree',
    });
    useNavSceneStore.getState().openWorkspaceResources(target.id);
  }, [canOpen, target, scope]);

  const createTerminal = useCallback(() => {
    if (!canOpen || !target || !scope.isCurrent()) return;
    window.dispatchEvent(new CustomEvent('terminal-create-requested', {
      detail: {
        surfaceId: scope.surfaceId,
        resourceScope: {
          surfaceId: scope.surfaceId,
          workspaceId: target.id,
          workspacePath: target.rootPath,
          remoteConnectionId: target.connectionId,
        },
      },
    }));
  }, [canOpen, target, scope]);

  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    void Promise.allSettled([
      gitTrackingEnabled ? gitState.refresh?.({ force: true }) : Promise.resolve(),
      loadItems(),
      loadBgJobs(sessionId ?? undefined),
    ]).finally(() => {
      window.setTimeout(() => setRefreshing(false), 380);
    });
  }, [gitTrackingEnabled, gitState, loadItems, loadBgJobs, sessionId]);

  const handleOpenChangedFile = useCallback((row: InspectorChangeRow) => {
    if (!target) return;
    const fullPath = row.path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(row.path)
      ? row.path
      : `${target.rootPath.replace(/[\\/]+$/, '')}/${row.path.replace(/^[/\\]+/, '')}`;
    addCanvasTab({
      type: 'code-editor',
      title: row.name,
      data: { filePath: fullPath, fileName: row.name },
      metadata: {
        filePath: fullPath,
        resourceScope: {
          surfaceId: scope.surfaceId,
          workspaceId: target.id,
          workspacePath: target.rootPath,
          remoteConnectionId: target.connectionId,
        },
      },
    }, 'active');
    expandSessionAuxPane();
  }, [target, addCanvasTab, scope.surfaceId]);

  const dockSummaryLabel = liveRunCount > 0
    ? t('inspector.dockRunning', { count: liveRunCount })
    : t('inspector.dockIdle');

  return (
    <div
      className="flint-conductor-inspector"
      data-openbitfun-component="conductor-inspector"
      data-openbitfun-part="root"
      data-testid="conductor-inspector"
    >
      {/* 1. Compact Workspace Context Strip */}
      <div
        className="flint-conductor-inspector__header"
        data-openbitfun-component="conductor-inspector"
        data-openbitfun-part="header"
      >
        <div className="flint-conductor-inspector__branch-group">
          {canSwitchBranch ? (
            <button
              ref={branchBtnRef}
              type="button"
              className="flint-conductor-inspector__branch-pill"
              aria-expanded={branchPickerOpen}
              onClick={() => setBranchPickerOpen(prev => !prev)}
            >
              <GitBranch size={12} aria-hidden="true" />
              <OverflowText className="flint-conductor-inspector__branch-name">
                {branchName}
              </OverflowText>
              <ChevronDown size={11} className="flint-conductor-inspector__branch-caret" aria-hidden="true" />
            </button>
          ) : (
            <div className="flint-conductor-inspector__branch">
              <GitBranch size={12} aria-hidden="true" />
              <OverflowText className="flint-conductor-inspector__branch-name">
                {branchName}
              </OverflowText>
            </div>
          )}

          {(totalAdded > 0 || totalRemoved > 0) && (
            <button
              type="button"
              className="flint-conductor-inspector__diff-summary"
              title={t('inspector.changes')}
              onClick={() => setActiveTab('changes')}
            >
              {totalAdded > 0 && <span className="is-added">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="is-removed">-{totalRemoved}</span>}
            </button>
          )}
        </div>

        <div className="flint-conductor-inspector__header-actions">
          {canReopen && (
            <Button
              size="xs"
              variant="quiet"
              onClick={() => {
                if (!scope.isCurrent()) return;
                reopenClosedTab();
                expandSessionAuxPane();
              }}
            >
              {t('canvas.empty.reopen', { title: lastClosed!.tab.title })}
            </Button>
          )}
          <Tooltip content={t('inspector.refresh')} placement="bottom">
            <IconButton
              size="xs"
              variant="quiet"
              aria-label={t('inspector.refresh')}
              data-testid="inspector-refresh-btn"
              icon={<RefreshCw size={13} className={refreshing ? 'is-spin' : undefined} />}
              onClick={handleRefresh}
            />
          </Tooltip>
          <Tooltip content={t('canvas.empty.newTerminal')} placement="bottom">
            <IconButton
              size="xs"
              variant="quiet"
              disabled={!canOpen}
              aria-label={t('canvas.empty.newTerminal')}
              data-testid="inspector-header-terminal-btn"
              icon={<Terminal size={13} />}
              onClick={createTerminal}
            />
          </Tooltip>
        </div>
      </div>

      {canSwitchBranch && branchPickerOpen && (
        <Suspense fallback={null}>
          <LazyBranchQuickSwitch
            isOpen={branchPickerOpen}
            onClose={() => setBranchPickerOpen(false)}
            repositoryPath={gitScope}
            currentBranch={branchName}
            anchorRef={branchBtnRef}
            onSwitchSuccess={() => {
              setBranchPickerOpen(false);
              void gitState.refresh?.({ force: true });
            }}
          />
        </Suspense>
      )}

      {/* 2. Four Real-Capability Underline Tabs */}
      <div
        className="flint-conductor-inspector__tabs"
        role="tablist"
        aria-label={t('inspector.tabsLabel')}
        data-openbitfun-component="conductor-inspector"
        data-openbitfun-part="tabs"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'items'}
          className={`flint-conductor-inspector__tab${activeTab === 'items' ? ' is-active' : ''}`}
          data-testid="inspector-tab-items"
          onClick={() => setActiveTab('items')}
        >
          <span>{t('inspector.items')}</span>
          {needsYouCount > 0 && (
            <span className="flint-conductor-inspector__tab-badge is-needs-you" data-testid="inspector-items-needs-you-badge">
              {needsYouCount}
            </span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'changes'}
          className={`flint-conductor-inspector__tab${activeTab === 'changes' ? ' is-active' : ''}`}
          data-testid="inspector-tab-changes"
          onClick={() => setActiveTab('changes')}
        >
          <span>{t('inspector.changes')}</span>
          {changeRows.length > 0 && (
            <span className="flint-conductor-inspector__tab-count">{changeRows.length}</span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'files'}
          className={`flint-conductor-inspector__tab${activeTab === 'files' ? ' is-active' : ''}`}
          data-testid="inspector-tab-files"
          onClick={() => setActiveTab('files')}
        >
          <span>{t('inspector.files')}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'run'}
          className={`flint-conductor-inspector__tab${activeTab === 'run' ? ' is-active' : ''}`}
          data-testid="inspector-tab-run"
          onClick={() => setActiveTab('run')}
        >
          {liveRunCount > 0 && <span className="flint-conductor-inspector__live-dot" aria-hidden="true" />}
          <span>{t('inspector.run')}</span>
          {liveRunCount > 0 && (
            <span className="flint-conductor-inspector__tab-count">{liveRunCount}</span>
          )}
        </button>
      </div>

      {/* 3. Main Tab Panel Body */}
      <div
        className="flint-conductor-inspector__body"
        role="tabpanel"
        data-openbitfun-component="conductor-inspector"
        data-openbitfun-part="body"
      >
        {activeTab === 'items' && <ItemsPanel />}

        {activeTab === 'changes' && (
          <InspectorChangesTab rows={changeRows} onOpenFile={handleOpenChangedFile} />
        )}

        {activeTab === 'files' && (
          <InspectorFilesTab
            workspace={target}
            workspaceName={workspaceName}
            canOpen={canOpen}
            onBrowseFiles={browseFiles}
          />
        )}

        {activeTab === 'run' && (
          <InspectorRunTab
            sessionId={sessionId}
            canOpen={canOpen}
            onCreateTerminal={createTerminal}
          />
        )}
      </div>

      {/* 4. Ultra-Slim 32px Collapsible Status Dock (collapsed by default) */}
      <div
        className={`flint-conductor-inspector__dock${dockExpanded ? ' is-expanded' : ' is-collapsed'}`}
        data-openbitfun-component="conductor-inspector"
        data-openbitfun-part="dock"
        data-testid="conductor-inspector-dock"
      >
        <div className="flint-conductor-inspector__dock-header">
          <button
            type="button"
            className="flint-conductor-inspector__dock-summary-btn"
            aria-expanded={dockExpanded}
            aria-label={t('inspector.toggleDock')}
            data-testid="inspector-dock-toggle"
            onClick={() => setDockExpanded(prev => !prev)}
          >
            {dockExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronUp size={12} aria-hidden="true" />}
            {liveRunCount > 0 && <span className="flint-conductor-inspector__live-dot" aria-hidden="true" />}
            <span className="flint-conductor-inspector__dock-summary-text">{dockSummaryLabel}</span>
          </button>

          <div className="flint-conductor-inspector__dock-actions">
            <Tooltip content={t('inspector.dockNewTerminal')} placement="top">
              <IconButton
                size="xs"
                variant="quiet"
                disabled={!canOpen}
                aria-label={t('inspector.dockNewTerminal')}
                icon={<Plus size={12} />}
                onClick={createTerminal}
              />
            </Tooltip>
          </div>
        </div>

        {dockExpanded && (
          <div className="flint-conductor-inspector__dock-body" data-testid="inspector-dock-body">
            {latestJob ? (
              <>
                <div className="flint-conductor-inspector__dock-drawer-head">
                  <span className="flint-conductor-inspector__dock-drawer-title" title={latestJob.title}>
                    {latestJob.title}
                  </span>
                  <button
                    type="button"
                    className="flint-conductor-inspector__inline-filter"
                    onClick={() => {
                      setDockExpanded(false);
                      setActiveTab('run');
                    }}
                  >
                    {t('inspector.viewAllRuns')}
                  </button>
                </div>
                <pre className="flint-conductor-inspector__dock-log">
                  {dockTailLines && dockTailLines.length > 0
                    ? dockTailLines.join('\n')
                    : (latestJob.lastOutputLine || `$ ${latestJob.command}`)}
                </pre>
              </>
            ) : (
              <div className="flint-conductor-inspector__dock-empty">
                <span className="flint-conductor-inspector__muted-copy">{t('inspector.noBgJobs')}</span>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canOpen}
                  onClick={createTerminal}
                  leadingIcon={<Terminal size={12} aria-hidden="true" />}
                >
                  {t('inspector.dockNewTerminal')}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default ConductorInspector;
