/**
 * MainNav — primary product navigation sidebar.
 *
 * Layout (top to bottom):
 *   1. Search
 *   2. Personal Overview and Task Board
 *   3. Unified Sessions (all or grouped by project / assistant)
 */

import React, { Suspense, useCallback, useState, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  OverflowText,
  Icon,
  IconButton,
  KeyHint,
  NavigationPanel,
  NavigationPanelBody,
  NavigationPanelContent,
  NavigationPanelHeader,
  NavigationPanelItem,
  Tooltip,
} from '@openbitfun/ui';
import { House } from 'lucide-react';
// import { PanelsTopLeft } from 'lucide-react'; // temporarily hidden: Pages nav entry
import { useSceneManager } from '../../hooks/useSceneManager';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import SectionHeader from './components/SectionHeader';
import StickySectionHeader from './components/StickySectionHeader';
import DeviceWorkspaceSections from './sections/devices/DeviceWorkspaceSections';
import WorkspaceListSection from './sections/workspaces/WorkspaceListSection';
import { useSceneStore } from '../../stores/sceneStore';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import { getIdentityFilePath } from '@/app/scenes/my-agent/identityDocument';
import type { CreateAssistantRequest } from './components/CreateAssistantModal';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { createLogger } from '@/shared/utils/logger';
import { isRemoteWorkspace } from '@/shared/types';
import { useSSHRemoteContext } from '@/features/ssh-remote/SSHRemoteContext';
import { savedConnectionConfig } from '@/features/ssh-remote/savedConnectionConfig';
import { workspacePresetHost } from '@/features/ssh-remote/useWorkspaceSourceOptions';
import { canRepairSshCredentials, sshConnectionErrorKey, workspaceSourceErrorKey } from '@/features/ssh-remote/workspaceSourceError';
import type { WorkspaceConnectionTarget } from '@/features/ssh-remote/types';
import { openGlobalSearch } from '@/app/global-search/globalSearchStore';
import { useSidebarNavigation } from '@/app/navigation/useSidebarNavigation';
import PinnedNavigationItems from './components/PinnedNavigationItems';
import ChiefPinnedItem, { ChiefAssistantItem } from './components/ChiefPinnedItem';
import { createProject, type ProjectDraft, type ProjectFolder } from '@/app/services/createProject';
import { useWorkspaceSessionViewStore } from './workspaceSessionView';
import { getActiveSurfaceId, getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { subscribeWorkspaceReveal } from '@/infrastructure/services/business/workspaceDisplayOrder';
import { useNurseryStore } from '@/app/scenes/profile/nurseryStore';
import { RetainedMountBoundary } from '@/shared/presence';
import { lazyWithRecovery } from '@/shared/utils/lazyWithRecovery';
import {
  getGlobalSearchShortcutLabel,
  splitGlobalSearchShortcutLabel,
  subscribeGlobalSearchShortcut,
} from '@/app/global-search/globalSearchShortcut';

import {
  beginOptimisticTopActionSelection,
  scheduleOptimisticTopAction,
  useOptimisticNavSelection,
} from './optimisticNavSelection';
import './NavPanel.scss';
import type { WorkspaceConnectionPreset } from '@/features/ssh-remote/useWorkspaceSourceOptions';

const log = createLogger('MainNav');
const NewProjectDialog = lazyWithRecovery(() =>
  import('../NewProjectDialog').then(module => ({ default: module.NewProjectDialog }))
);
const CreateAssistantModal = lazyWithRecovery(() =>
  import('./components/CreateAssistantModal').then(module => ({ default: module.CreateAssistantModal }))
);
const SSHConnectionDialog = lazyWithRecovery(() =>
  import('@/features/ssh-remote/SSHConnectionDialog').then(module => ({ default: module.SSHConnectionDialog }))
);
const RemoteFileBrowser = lazyWithRecovery(() =>
  import('@/features/ssh-remote/RemoteFileBrowser').then(module => ({ default: module.RemoteFileBrowser }))
);

const MainNav: React.FC = () => {
  const sshRemote = useSSHRemoteContext();
  const sshRemoteRef = useRef(sshRemote);
  sshRemoteRef.current = sshRemote;
  const [isSSHConnectionDialogOpen, setIsSSHConnectionDialogOpen] = useState(false);
  const [connectionTargetType, setConnectionTargetType] = useState<WorkspaceConnectionTarget>('ssh');
  const [connectionPreset, setConnectionPreset] = useState<WorkspaceConnectionPreset>();
  const remoteHostResolver = useRef<((host: NonNullable<ProjectFolder['remote']> | null) => void) | null>(null);

  const { openScene } = useSceneManager();
  const activeTabId = useSceneStore(s => s.activeTabId);
  const sidebarNavigation = useSidebarNavigation();
  const optimisticNav = useOptimisticNavSelection();
  const isOverviewActive = optimisticNav.workspaceId || optimisticNav.sessionId
    ? false
    : optimisticNav.topActionId
      ? optimisticNav.topActionId === 'personal-overview'
      : !sidebarNavigation.selectedId && typeof activeTabId === 'string' && (
          ['personal-overview', 'profile', 'agents', 'skills', 'sparks'].includes(activeTabId)
          || activeTabId.startsWith('spark:')
        );
  const { t } = useI18n('common');
  const searchShortcutLabel = useSyncExternalStore(
    subscribeGlobalSearchShortcut,
    getGlobalSearchShortcutLabel,
    getGlobalSearchShortcutLabel,
  );
  const searchShortcutHint = splitGlobalSearchShortcutLabel(searchShortcutLabel);
  const {
    currentWorkspace,
    openedWorkspacesList,
  } = useWorkspaceContext();

  const sectionsScrollRef = useRef<HTMLDivElement | null>(null);
  const assistantContentRef = useRef<HTMLDivElement | null>(null);
  const sessionContentRef = useRef<HTMLDivElement | null>(null);
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
  const [assistantModalOpen, setAssistantModalOpen] = useState(false);
  const [showAssistantChoice, setShowAssistantChoice] = useState(true);
  const [remoteFolderTarget, setRemoteFolderTarget] = useState<ProjectFolder | null>(null);
  const remoteFolderResolver = useRef<((folder: ProjectFolder | null) => void) | null>(null);
  const finishRemoteFolderPick = useCallback((folder: ProjectFolder | null) => {
    remoteFolderResolver.current?.(folder);
    remoteFolderResolver.current = null;
    setRemoteFolderTarget(null);
  }, []);
  useEffect(() => () => { remoteFolderResolver.current?.(null); }, []);
  useEffect(() => () => { remoteHostResolver.current?.(null); }, []);

  const handleSelectRemoteHost = useCallback(async (target: WorkspaceConnectionTarget, preset?: WorkspaceConnectionPreset) => {
    const scope = getActiveSurfaceScope();
    const profile = workspacePresetHost(preset);
    if (profile && !preset?.edit && (profile.username !== '' || profile.wsl || profile.container?.local)) {
      try {
        const result = await sshRemoteRef.current.connect(profile.id, savedConnectionConfig(profile), { browseAfterConnect: false });
        scope.assertCurrent('accept connected project source');
        return { connectionId: result?.connectionId || profile.id, connectionName: profile.name, sshHost: profile.host };
      } catch (cause) {
        scope.assertCurrent('retry project source authentication');
        if (profile.wsl || profile.container?.local || !canRepairSshCredentials(profile.authType, cause)) {
          log.error('Failed to connect selected project source', cause);
          throw new Error(t(profile.wsl || profile.container?.local ? workspaceSourceErrorKey(target, cause) : sshConnectionErrorKey(cause)));
        }
        preset = { kind: 'saved', connection: profile, authenticate: true };
      }
    }
    return new Promise<NonNullable<ProjectFolder['remote']> | null>(resolve => {
      remoteHostResolver.current = resolve;
      setConnectionTargetType(target); setConnectionPreset(preset); setIsSSHConnectionDialogOpen(true);
    });
  }, [t]);

  const handlePickRemoteFolder = useCallback(async (target: WorkspaceConnectionTarget, existing?: ProjectFolder, preset?: WorkspaceConnectionPreset) => {
    const scope = getActiveSurfaceScope();
    const remote = existing?.remote ?? await handleSelectRemoteHost(target, preset);
    scope.assertCurrent('browse selected project environment');
    if (!remote) return null;
    return new Promise<ProjectFolder | null>(resolve => {
      remoteFolderResolver.current = resolve;
      setRemoteFolderTarget({ path: existing?.path || '', remote });
    });
  }, [handleSelectRemoteHost]);

  const handleConfirmProject = useCallback(async (draft: ProjectDraft) => {
    const scope = getActiveSurfaceScope();
    const succeeded = await createProject(draft, async folder => {
      const remote = sshRemoteRef.current;
      if (folder.remote?.connectionId !== remote.connectionId) {
        throw new Error(t('newProject.remoteConnectionChanged'));
      }
      if (!(await remote.openWorkspace(folder.path))) {
        // A cancelled rebind returns to this draft, not the provider's standalone picker.
        remote.setShowFileBrowser(false);
        return null;
      }
      const workspace = workspaceManager.getState().currentWorkspace;
      if (!workspace) throw new Error(t('newProject.errorCreateFailed'));
      return workspace;
    });
    scope.assertCurrent('reveal created project');
    // The flat session view has no row for a new project without sessions.
    if (succeeded) useWorkspaceSessionViewStore.getState().setGrouping('grouped');
    return succeeded;
  }, [t]);

  const closeWorkspaceDialog = useCallback(() => {
    setWorkspaceDialogOpen(false);
  }, []);

  const openWorkspaceDialog = useCallback(() => {
    setShowAssistantChoice(false);
    setWorkspaceDialogOpen(true);
  }, []);

  // Menu, Welcome and global search use the same source pickers as the sidebar.
  useEffect(() => {
    const onNewProject = () => {
      setShowAssistantChoice(false);
      setWorkspaceDialogOpen(true);
    };
    window.addEventListener('nav:new-project', onNewProject);
    return () => window.removeEventListener('nav:new-project', onNewProject);
  }, []);

  // Explicitly opening or re-adding a project workspace from any entry point
  // switches out of the flat session list so the project header can be revealed.
  useEffect(() => subscribeWorkspaceReveal(request => {
    if (request.surfaceId !== getActiveSurfaceId()) return;
    if (useWorkspaceSessionViewStore.getState().grouping === 'all') {
      useWorkspaceSessionViewStore.getState().setGrouping('grouped');
    }
  }), []);

  const handleCreateAssistant = useCallback(async (request?: CreateAssistantRequest) => {
    const scope = getActiveSurfaceScope();
    const { identityDocument, ...hostRequest } = request ?? {};
    const workspace = await workspaceManager.createAssistantWorkspace(hostRequest);
    if (identityDocument) {
      try {
        await workspaceAPI.writeWorkspaceFile(
          workspace.id,
          getIdentityFilePath(workspace.rootPath),
          identityDocument,
        );
      } catch (error) {
        // Creation already succeeded; do not invite a duplicate-assistant retry.
        log.error('Failed to persist new assistant identity', error);
      }
    }
    scope.assertCurrent('open newly created assistant');
    useNurseryStore.getState().openAssistant(workspace.id);
    openScene('assistant');
  }, [openScene]);

  const handleSelectRemoteWorkspace = useCallback(async (path: string) => {
    try {
      if (remoteFolderResolver.current && remoteFolderTarget?.remote) {
        finishRemoteFolderPick({ path, remote: remoteFolderTarget.remote });
        return;
      }
      if (!(await sshRemote.openWorkspace(path))) {
        return;
      }
      sshRemote.setShowFileBrowser(false);
      setIsSSHConnectionDialogOpen(false);
    } catch (err) {
      log.error('Failed to open remote workspace', err);
    }
  }, [sshRemote, remoteFolderTarget, finishRemoteFolderPick]);

  const newAssistantTooltip = t('nav.assistants.newAssistant');
  const addProjectTooltip = t('nav.workspaces.addProject');
  return (
    <>
    <NavigationPanel
      className="openbitfun-nav-panel__main-nav"
    >
      <NavigationPanelHeader className="openbitfun-nav-panel__main-nav-header">
        <div data-openbitfun-component="nav-panel" data-openbitfun-part="brandHeader" className="openbitfun-nav-panel__brand-header">
        <div className="openbitfun-nav-panel__utility-row" data-openbitfun-component="nav-panel" data-openbitfun-part="utilityRow">
          <div className="openbitfun-nav-panel__brand-search" data-openbitfun-component="nav-panel" data-openbitfun-part="search">
            <Tooltip content={t('nav.search.triggerTooltip')} placement="right" followCursor>
              <button data-overflow-trigger
                type="button"
                className="openbitfun-nav-panel__search-trigger"
                data-openbitfun-component="nav-panel"
                data-openbitfun-part="searchTrigger"
                onClick={() => openGlobalSearch()}
                aria-label={t('nav.search.triggerTooltip')}
                data-testid="nav-search-trigger"
              >
                <span className="openbitfun-nav-panel__search-trigger__icon" aria-hidden="true">
                  <span className="openbitfun-nav-panel__search-trigger__icon-inner">
                    <Icon name="search" size="xs" />
                  </span>
                </span>
                <OverflowText className="openbitfun-nav-panel__search-trigger__label">
                  {t('nav.search.triggerPlaceholder')}
                </OverflowText>
                <KeyHint
                  data-testid="nav-search-shortcut"
                  aria-hidden="true"
                  icon={searchShortcutHint.modifier}
                >
                  {searchShortcutHint.key}
                </KeyHint>
              </button>
            </Tooltip>
          </div>
        </div>
        </div>
      </NavigationPanelHeader>
      <NavigationPanelBody className="openbitfun-nav-panel__sections" ref={sectionsScrollRef} scrollbarVisibility="hidden">
        <NavigationPanelContent className="openbitfun-nav-panel__main-nav-content">
        <div data-testid="nav-sections" className="openbitfun-nav-panel__sections-slot">
        <div data-openbitfun-component="nav-panel" data-openbitfun-part="topActions" className="openbitfun-nav-panel__top-actions">
          <Tooltip content={t('nav.items.personalOverview')} placement="right" followCursor>
            <NavigationPanelItem
              className="openbitfun-nav-panel__top-action-item openbitfun-nav-panel__top-action-item--root"
              triggerClassName={`openbitfun-nav-panel__top-action-btn${isOverviewActive ? ' is-active' : ''}`}
              data-openbitfun-component="nav-panel"
              data-openbitfun-part="topAction"
              data-openbitfun-action="personal-overview"
              data-openbitfun-state={isOverviewActive ? 'active' : ''}
              onClick={() => {
                const token = beginOptimisticTopActionSelection('personal-overview');
                scheduleOptimisticTopAction(token, () => openScene('personal-overview'));
              }}
              aria-label={t('nav.items.personalOverview')}
              data-testid="nav-personal-overview"
              leading={<span className="openbitfun-nav-panel__top-action-icon-slot"><Icon glyph={House} size="sm" /></span>}
              selected={isOverviewActive}
            >
              {t('nav.items.personalOverview')}
            </NavigationPanelItem>
          </Tooltip>

          <ChiefPinnedItem />

          <PinnedNavigationItems navigation={sidebarNavigation} />
        </div>

        {/* Section A: Assistants */}
        <div className="openbitfun-nav-panel__section" data-openbitfun-component="nav-panel" data-openbitfun-part="section" data-openbitfun-section="assistants">
          <StickySectionHeader scrollRootRef={sectionsScrollRef} contentRef={assistantContentRef}>
            <SectionHeader
              label={t('nav.items.assistants')}
              actions={
                <div className="openbitfun-nav-panel__workspace-action-wrap">
                  <Tooltip content={newAssistantTooltip} placement="right" followCursor disabled={assistantModalOpen}>
                    <IconButton
                      className={`openbitfun-nav-panel__section-action${assistantModalOpen ? ' is-active' : ''}`}
                      aria-label={newAssistantTooltip}
                      aria-haspopup="dialog"
                      aria-expanded={assistantModalOpen}
                      onClick={() => setAssistantModalOpen(true)}
                      data-testid="nav-assistant-add-btn"
                      icon={<Icon name="plus" size="xs" />}
                      size="xs"
                      variant="quiet"
                    />
                  </Tooltip>
                </div>
              }
            />
          </StickySectionHeader>
          <div ref={assistantContentRef} className="openbitfun-nav-panel__items" data-openbitfun-component="nav-panel" data-openbitfun-part="sectionContent">
            <ChiefAssistantItem />
            <WorkspaceListSection variant="assistants" scrollRootRef={sectionsScrollRef} />
          </div>
        </div>

        {/* Section B: Code Projects / Workspaces */}
        <div className="openbitfun-nav-panel__section" data-openbitfun-component="nav-panel" data-openbitfun-part="section" data-openbitfun-section="projects">
          <StickySectionHeader scrollRootRef={sectionsScrollRef} contentRef={sessionContentRef}>
            <SectionHeader
              label={t('nav.items.projects')}
              actions={
                <div className="openbitfun-nav-panel__workspace-action-wrap">
                  <Tooltip content={addProjectTooltip} placement="right" followCursor disabled={workspaceDialogOpen}>
                    <IconButton
                      className={`openbitfun-nav-panel__section-action${workspaceDialogOpen ? ' is-active' : ''}`}
                      aria-label={addProjectTooltip}
                      aria-haspopup="dialog"
                      aria-expanded={workspaceDialogOpen}
                      onClick={() => { void openWorkspaceDialog(); }}
                      data-testid="nav-workspace-add-btn"
                      icon={<Icon name="plus" size="xs" />}
                      size="xs"
                      variant="quiet"
                    />
                  </Tooltip>
                </div>
              }
            />
          </StickySectionHeader>
          <div ref={sessionContentRef} className="openbitfun-nav-panel__items" data-openbitfun-component="nav-panel" data-openbitfun-part="sectionContent">
            <DeviceWorkspaceSections variant="projects" scrollRootRef={sectionsScrollRef} />
          </div>
        </div>
        </div>
        </NavigationPanelContent>
      </NavigationPanelBody>
    </NavigationPanel>

      <RetainedMountBoundary present={assistantModalOpen}>
        <Suspense fallback={null}>
          <CreateAssistantModal
            open={assistantModalOpen}
            onClose={() => setAssistantModalOpen(false)}
            onCreate={handleCreateAssistant}
          />
        </Suspense>
      </RetainedMountBoundary>

      <RetainedMountBoundary present={workspaceDialogOpen}>
        <Suspense fallback={null}>
          <NewProjectDialog
            isOpen={workspaceDialogOpen}
            onClose={closeWorkspaceDialog}
            onConfirm={handleConfirmProject}
            onPickRemoteFolder={handlePickRemoteFolder}
            onSelectRemoteHost={handleSelectRemoteHost}
            onCreateAssistant={showAssistantChoice ? handleCreateAssistant : undefined}
            onSelectDevice={undefined}
            deviceOptions={undefined}
            defaultParentPath={currentWorkspace && !isRemoteWorkspace(currentWorkspace) ? currentWorkspace.rootPath : undefined}
            data-testid="nav-workspace-dialog"
          />
        </Suspense>
      </RetainedMountBoundary>

      {/* SSH Remote Dialogs */}
      <RetainedMountBoundary present={isSSHConnectionDialogOpen}>
        <Suspense fallback={null}>
          <SSHConnectionDialog
            open={isSSHConnectionDialogOpen}
            initialTargetType={connectionTargetType}
            initialPreset={connectionPreset}
            fixedSource
            confirmLabel={t('ssh.remote.connect')}
            browseAfterConnect={false}
            onConnected={(config, connectionId) => {
              remoteHostResolver.current?.({ connectionId, connectionName: config.name, sshHost: config.host });
              remoteHostResolver.current = null;
            }}
            onClose={() => { remoteHostResolver.current?.(null); remoteHostResolver.current = null; setIsSSHConnectionDialogOpen(false); }}
          />
        </Suspense>
      </RetainedMountBoundary>
      {(remoteFolderTarget?.remote || (!workspaceDialogOpen && sshRemote.showFileBrowser && sshRemote.connectionId)) && (
        <Suspense fallback={null}>
          <RemoteFileBrowser
            connectionId={remoteFolderTarget?.remote?.connectionId || sshRemote.connectionId!}
            initialPath={remoteFolderTarget?.path || sshRemote.remoteFileBrowserInitialPath}
            homePath={sshRemote.remoteFileBrowserInitialPath}
            selectDirectoriesOnly
            onSelect={handleSelectRemoteWorkspace}
            onCancel={() => {
              if (remoteFolderResolver.current) { finishRemoteFolderPick(null); return; }
              const hasActiveRemoteWorkspace =
                Boolean(sshRemote.remoteWorkspace) ||
                openedWorkspacesList.some(workspace =>
                  isRemoteWorkspace(workspace) &&
                  workspace.connectionId === sshRemote.connectionId
                );
              sshRemote.setShowFileBrowser(false);
              if (!hasActiveRemoteWorkspace) {
                void sshRemote.disconnect();
              }
            }}
          />
        </Suspense>
      )}
    </>
  );
};

export default MainNav;
