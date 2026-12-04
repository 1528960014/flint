import React, { useMemo, useState, useSyncExternalStore } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FolderOpen,
  GitBranch,
  Play,
  Plus,
  Terminal,
} from 'lucide-react';
import { Button, Icon, IconButton, OverflowText, Switch, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { isTauriRuntime } from '@/infrastructure/runtime';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { getActiveSurfaceScope, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { useNavSceneStore } from '@/app/stores/navSceneStore';
import { useWorkspaceResourceState } from '@/app/scenes/workspace-resources/workspaceResourceState';
import { useCanvasStore } from '@/app/components/panels/content-canvas';
import { isCanvasTabVisibleForSession } from '@/app/components/panels/content-canvas/types';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { ContentResourceScope } from '@/shared/types/contentResource';
import { useGitState } from '@/tools/git/hooks/useGitState';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { collectChangedFilesFromItems } from '@/flow_chat/components/modern/TurnChangedFilesBar';
import { moduleRegistry } from '@/app/scenes/modules';
import { useFlintModules } from '@/app/scenes/useFlintModules';
import ItemsPanel from './items/ItemsPanel';
import { expandSessionAuxPane } from './sessionPanelLayout';
import './ConductorInspector.scss';

type InspectorTab = 'items' | 'changes' | 'files' | 'checks' | 'extensions';
type DockTab = 'run' | 'terminal';

export interface InspectorChangeRow {
  path: string;
  dir: string;
  name: string;
  status: string;
  added?: number;
  removed?: number;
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
  const { t: tCommon } = useI18n('common');
  const { workspace, workspaceName } = useCurrentWorkspace();
  const scope = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceScope, getActiveSurfaceScope);
  const target = workspace && (!workspacePath || workspace.rootPath === workspacePath) ? workspace : null;
  const canOpen = Boolean(target && (target.workspaceKind !== 'remote' || target.connectionId));

  const [activeTab, setActiveTab] = useState<InspectorTab>('changes');
  const [dockTab, setDockTab] = useState<DockTab>('run');
  const [dockExpanded, setDockExpanded] = useState(true);

  // M8A: warm flint-amber needs-you badge on the Items tab, shared with the kanban.
  const orchestrationItems = useOrchestrationStore(state => state.items);
  const needsYouCount = useMemo(
    () => orchestrationItems.filter(item => item.status === 'needs_you' && item.questions.length > 0).length,
    [orchestrationItems],
  );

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

  const gitScope = useMemo(
    () => ({
      workspaceId: target?.id ?? '',
      rootPath: target?.rootPath ?? '',
    }),
    [target?.id, target?.rootPath],
  );
  const gitState = useGitState({
    repositoryPath: gitScope,
    isActive: Boolean(target?.id && isTauriRuntime()),
    refreshOnMount: Boolean(target?.id && isTauriRuntime()),
    refreshOnActive: false,
    layers: ['basic', 'status'],
  });

  const activeSession = useSyncExternalStore(
    notify => flowChatStore.subscribe(() => notify()),
    () => (sessionId ? flowChatStore.getState().sessions.get(sessionId) ?? null : null),
    () => (sessionId ? flowChatStore.getState().sessions.get(sessionId) ?? null : null),
  );

  const modules = useFlintModules();

  const changeRows = useMemo<InspectorChangeRow[]>(() => {
    const map = new Map<string, InspectorChangeRow>();

    // 1. Live git repository status entries
    for (const entry of [...(gitState.staged ?? []), ...(gitState.unstaged ?? [])]) {
      const { dir, name } = splitDisplayPath(entry.path);
      if (!map.has(entry.path)) {
        map.set(entry.path, {
          path: entry.path,
          dir,
          name,
          status: (entry.workdir_status || entry.index_status || entry.status || 'M').slice(0, 1).toUpperCase(),
        });
      }
    }
    for (const untrackedPath of gitState.untracked ?? []) {
      const { dir, name } = splitDisplayPath(untrackedPath);
      if (!map.has(untrackedPath)) {
        map.set(untrackedPath, {
          path: untrackedPath,
          dir,
          name,
          status: 'A',
        });
      }
    }

    // 2. Session-modified files with line diff counts from assistant turns
    if (activeSession?.dialogTurns) {
      const allTurnItems = activeSession.dialogTurns.flatMap(turn =>
        turn.modelRounds.flatMap(round => round.items),
      );
      const sessionFiles = collectChangedFilesFromItems(allTurnItems);
      for (const file of sessionFiles) {
        const { dir, name } = splitDisplayPath(file.path);
        const existing = map.get(file.path);
        if (existing) {
          existing.added = (existing.added ?? 0) + file.added;
          existing.removed = (existing.removed ?? 0) + file.removed;
        } else {
          map.set(file.path, {
            path: file.path,
            dir,
            name,
            status: 'M',
            added: file.added,
            removed: file.removed,
          });
        }
      }
    }

    return Array.from(map.values());
  }, [activeSession, gitState.staged, gitState.unstaged, gitState.untracked]);

  const branchName = gitState.currentBranch || 'main';
  const totalAdded = changeRows.reduce((sum, row) => sum + (row.added ?? 0), 0);
  const totalRemoved = changeRows.reduce((sum, row) => sum + (row.removed ?? 0), 0);

  const browseFiles = () => {
    if (!canOpen || !target || !scope.isCurrent()) return;
    useWorkspaceResourceState.getState().updateLayout(scope.key('workspace-resources', target.id), {
      filesCollapsed: false,
      fileView: 'tree',
    });
    useNavSceneStore.getState().openWorkspaceResources(target.id);
  };

  const createTerminal = () => {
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
  };

  const handleOpenChangedFile = (row: InspectorChangeRow) => {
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
  };

  return (
    <div
      className="flint-conductor-inspector"
      data-openbitfun-component="conductor-inspector"
      data-openbitfun-part="root"
      data-testid="conductor-inspector"
    >
      {/* Top workspace / branch header strip */}
      <div className="flint-conductor-inspector__header" data-openbitfun-component="conductor-inspector" data-openbitfun-part="header">
        <div className="flint-conductor-inspector__branch">
          <GitBranch size={13} aria-hidden="true" />
          <OverflowText className="flint-conductor-inspector__branch-name">
            {branchName}
          </OverflowText>
          {(totalAdded > 0 || totalRemoved > 0) && (
            <span className="flint-conductor-inspector__diff-summary">
              {totalAdded > 0 && <span className="is-added">+{totalAdded}</span>}
              {totalRemoved > 0 && <span className="is-removed">-{totalRemoved}</span>}
            </span>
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
          <Button
            size="xs"
            variant="outline"
            disabled={!canOpen}
            onClick={browseFiles}
            leadingIcon={<FolderOpen size={12} aria-hidden="true" />}
          >
            {t('inspector.openFiles')}
          </Button>
        </div>
      </div>

      {/* Upper Tier: Underline Tab Bar */}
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
          aria-selected={activeTab === 'checks'}
          className={`flint-conductor-inspector__tab${activeTab === 'checks' ? ' is-active' : ''}`}
          data-testid="inspector-tab-checks"
          onClick={() => setActiveTab('checks')}
        >
          <span>{t('inspector.checks')}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'extensions'}
          className={`flint-conductor-inspector__tab${activeTab === 'extensions' ? ' is-active' : ''}`}
          data-testid="inspector-tab-extensions"
          onClick={() => setActiveTab('extensions')}
        >
          <span>{t('inspector.extensions')}</span>
        </button>
      </div>

      {/* Upper Tier Body */}
      <div className="flint-conductor-inspector__body" role="tabpanel" data-openbitfun-component="conductor-inspector" data-openbitfun-part="body">
        {activeTab === 'items' && <ItemsPanel />}
        {activeTab === 'changes' && (
          changeRows.length > 0 ? (
            <ul className="flint-conductor-inspector__file-list" data-testid="inspector-changes-list">
              {changeRows.map(row => (
                <li key={row.path}>
                  <button
                    type="button"
                    className="flint-conductor-inspector__file-row"
                    title={row.path}
                    onClick={() => handleOpenChangedFile(row)}
                  >
                    <FileCode2 size={13} className="flint-conductor-inspector__file-icon" aria-hidden="true" />
                    <span className="flint-conductor-inspector__file-path">
                      {row.dir && <span className="flint-conductor-inspector__file-dir">{row.dir}</span>}
                      <span className="flint-conductor-inspector__file-name">{row.name}</span>
                    </span>
                    <span className="flint-conductor-inspector__file-meta">
                      {(row.added ?? 0) > 0 && (
                        <span className="flint-conductor-inspector__stat-added">+{row.added}</span>
                      )}
                      {(row.removed ?? 0) > 0 && (
                        <span className="flint-conductor-inspector__stat-removed">-{row.removed}</span>
                      )}
                      {!(row.added || row.removed) && (
                        <span className="flint-conductor-inspector__file-status">{row.status}</span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <div className="flint-conductor-inspector__empty-note">
              <CheckCircle2 size={15} aria-hidden="true" />
              <span>{t('inspector.noChanges')}</span>
            </div>
          )
        )}

        {activeTab === 'files' && (
          <div className="flint-conductor-inspector__panel-section">
            <div className="flint-conductor-inspector__info-row">
              <span className="flint-conductor-inspector__info-label">{t('inspector.workspace')}</span>
              <OverflowText className="flint-conductor-inspector__info-value">
                {(target && workspaceName) || t('canvas.empty.title')}
              </OverflowText>
            </div>
            {target?.rootPath && (
              <div className="flint-conductor-inspector__path-preview" title={target.rootPath}>
                {target.rootPath}
              </div>
            )}
            <Button
              size="xs"
              variant="outline"
              disabled={!canOpen}
              onClick={browseFiles}
              leadingIcon={<FolderOpen size={13} aria-hidden="true" />}
            >
              {t('canvas.empty.browseFiles')}
            </Button>
          </div>
        )}

        {activeTab === 'checks' && (
          <div className="flint-conductor-inspector__panel-section">
            <div className="flint-conductor-inspector__check-row">
              <CheckCircle2 size={14} className="flint-conductor-inspector__check-ok" aria-hidden="true" />
              <span>{changeRows.length === 0 ? t('inspector.checksClean') : t('inspector.checksDirty', { count: changeRows.length })}</span>
            </div>
            <div className="flint-conductor-inspector__check-row">
              <GitBranch size={14} className="flint-conductor-inspector__check-muted" aria-hidden="true" />
              <span>{t('inspector.branch')}: {branchName}</span>
            </div>
          </div>
        )}

        {activeTab === 'extensions' && (
          <div className="flint-conductor-inspector__extensions-list">
            {modules
              .filter(({ definition }) => !definition.required && definition.id !== 'plugin.flint-checklist')
              .map(({ definition, enabled }) => {
                const name = definition.labelKey ? tCommon(definition.labelKey) : definition.label;
                return (
                  <div key={definition.id} className="flint-conductor-inspector__ext-row">
                    <Icon name={definition.icon} size="xs" aria-hidden="true" />
                    <span className="flint-conductor-inspector__ext-name">{name}</span>
                    <Switch
                      aria-label={tCommon('modules.enable', { name })}
                      checked={enabled}
                      onCheckedChange={next => { moduleRegistry.setEnabled(definition.id, next); }}
                    />
                  </div>
                );
              })}
            <Button
              size="xs"
              variant="quiet"
              onClick={() => {
                void import('@/app/scenes/settings/settingsStore').then(({ useSettingsStore }) => {
                  useSettingsStore.getState().openDestination({ pageId: 'tools.modules' });
                });
              }}
            >
              {t('inspector.openExtensions')}
            </Button>
          </div>
        )}
      </div>

      {/* Lower Tier: Collapsible Run / Terminal Dock */}
      <div
        className={`flint-conductor-inspector__dock${dockExpanded ? ' is-expanded' : ' is-collapsed'}`}
        data-openbitfun-component="conductor-inspector"
        data-openbitfun-part="dock"
        data-testid="conductor-inspector-dock"
      >
        <div className="flint-conductor-inspector__dock-header">
          <button
            type="button"
            className="flint-conductor-inspector__dock-toggle"
            aria-expanded={dockExpanded}
            aria-label={t('inspector.toggleDock')}
            data-testid="inspector-dock-toggle"
            onClick={() => setDockExpanded(prev => !prev)}
          >
            {dockExpanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </button>

          <button
            type="button"
            className={`flint-conductor-inspector__dock-tab${dockTab === 'run' ? ' is-active' : ''}`}
            onClick={() => { setDockTab('run'); setDockExpanded(true); }}
          >
            <Play size={11} aria-hidden="true" />
            <span>{t('inspector.run')}</span>
          </button>

          <button
            type="button"
            className={`flint-conductor-inspector__dock-tab${dockTab === 'terminal' ? ' is-active' : ''}`}
            onClick={() => { setDockTab('terminal'); setDockExpanded(true); }}
          >
            <Terminal size={11} aria-hidden="true" />
            <span>{t('inspector.terminal')}</span>
          </button>

          <div className="flint-conductor-inspector__dock-actions">
            <Tooltip content={t('canvas.empty.newTerminal')} placement="top">
              <IconButton
                size="xs"
                variant="quiet"
                disabled={!canOpen}
                aria-label={t('canvas.empty.newTerminal')}
                icon={<Plus size={13} />}
                onClick={createTerminal}
              />
            </Tooltip>
          </div>
        </div>

        {dockExpanded && (
          <div className="flint-conductor-inspector__dock-body" data-testid="inspector-dock-body">
            {dockTab === 'run' ? (
              <div className="flint-conductor-inspector__run-stage">
                <button
                  type="button"
                  className="flint-conductor-inspector__run-btn"
                  disabled={!canOpen}
                  onClick={createTerminal}
                  data-testid="inspector-start-dev-btn"
                >
                  <Play size={13} fill="currentColor" aria-hidden="true" />
                  <span>{t('inspector.startDev')}</span>
                </button>
              </div>
            ) : (
              <div className="flint-conductor-inspector__run-stage">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canOpen}
                  onClick={createTerminal}
                  leadingIcon={<Terminal size={12} aria-hidden="true" />}
                >
                  {t('canvas.empty.newTerminal')}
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
