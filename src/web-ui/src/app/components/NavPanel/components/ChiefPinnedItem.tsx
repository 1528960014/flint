import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Crown, Radar, SlidersHorizontal } from 'lucide-react';
import { IconButton, NavigationPanelItem, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import {
  ensureChiefAssistantWorkspace,
  findChiefAssistantWorkspace,
  localizeEngineLabel,
  resolveChiefDisplayName,
  useSuperAgentStore,
} from '@/core/super-agent';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useContentResourceStore } from '@/app/workbench/contentResourceStore';
import { useNurseryStore } from '@/app/scenes/profile/nurseryStore';
import { notificationService } from '@/shared/notification-system';
import { HarnessBrandIcon } from '@/shared/ui/HarnessBrandIcon';
import {
  getActiveSurfaceId,
  isSurfaceChangedError,
  onSurfaceActivated,
} from '@/infrastructure/peer-device/deviceSurface';
import WorkspaceItem from '../sections/workspaces/WorkspaceItem';
import { openLatestAssistantSession } from '../sections/workspaces/openLatestAssistantSession';
import {
  isWorkspaceBackedSessionGroupActive,
  isWorkspaceBackedSessionGroupSelected,
} from '../sessionNavigationProjection';
import {
  beginOptimisticTopActionSelection,
  scheduleOptimisticTopAction,
  useOptimisticNavSelection,
} from '../optimisticNavSelection';
import './ChiefPinnedItem.scss';

const ChiefPinnedItem: React.FC = () => {
  const { t } = useI18n('common');
  const activeTabId = useSceneStore((s) => s.activeTabId);
  const openScene = useSceneStore((s) => s.openScene);
  const badgeCount = useSuperAgentStore((s) =>
    (s.overview?.poolStats.pendingApprovals ?? 0) + (s.overview?.poolStats.activeAlerts ?? 0));
  const ensureSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const optimisticNav = useOptimisticNavSelection();

  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const isSelected = optimisticNav.workspaceId || optimisticNav.sessionId
    ? false
    : optimisticNav.topActionId
      ? optimisticNav.topActionId === 'super-agent'
      : activeTabId === 'super-agent';
  const superAgentLabel = t('nav.items.superAgent');

  return (
    <NavigationPanelItem
      className="openbitfun-nav-panel__top-action-item openbitfun-nav-panel__top-action-item--root openbitfun-nav-panel__chief-pinned-item"
      triggerClassName={`openbitfun-nav-panel__top-action-btn${isSelected ? ' is-active' : ''}`}
      data-openbitfun-component="nav-panel"
      data-openbitfun-part="chiefPinned"
      data-testid="nav-chief-pinned"
      selected={isSelected}
      aria-label={superAgentLabel}
      onClick={() => {
        const token = beginOptimisticTopActionSelection('super-agent');
        scheduleOptimisticTopAction(token, () => openScene('super-agent'));
      }}
      leading={(
        <span
          className="openbitfun-nav-panel__top-action-icon-slot"
          data-openbitfun-component="nav-panel"
          data-openbitfun-part="chiefPinned"
        >
          <Radar size={15} aria-hidden="true" />
        </span>
      )}
      actionContent={(
        <span className="openbitfun-nav-panel__chief-pinned-trailing">
          {badgeCount > 0 && (
            <span className="openbitfun-nav-panel__chief-badge" data-openbitfun-component="nav-panel" data-openbitfun-part="chiefBadge" data-testid="nav-chief-badge">
              {badgeCount}
            </span>
          )}
          <Tooltip content={t('nav.assistants.configureChief')} placement="right" followCursor>
            <IconButton
              size="xs"
              variant="quiet"
              aria-label={t('nav.assistants.configureChief')}
              data-testid="nav-chief-settings-btn"
              onClick={(event) => {
                event.stopPropagation();
                useNurseryStore.getState().openChief();
                openScene('assistant');
              }}
              icon={<SlidersHorizontal size={12} aria-hidden="true" />}
            />
          </Tooltip>
        </span>
      )}
    >
      {superAgentLabel}
    </NavigationPanelItem>
  );
};

export const ChiefAssistantItem: React.FC = () => {
  const { t } = useI18n('common');
  const { t: tProfile } = useI18n('scenes/profile');
  const openScene = useSceneStore((s) => s.openScene);
  const activeTab = useSceneStore((s) => s.openTabs.find((tab) => tab.id === s.activeTabId));
  const contentScope = useContentResourceStore((s) => (
    activeTab?.contentId ? s.resources[activeTab.contentId]?.scope : undefined
  ));
  const chiefConfig = useSuperAgentStore((s) => s.overview?.chiefConfig);
  const {
    openedWorkspacesList,
    allAssistantWorkspacesList,
    activeWorkspaceId,
    loading: workspacesLoading,
    setActiveWorkspace,
  } = useWorkspaceContext();
  const [openingChief, setOpeningChief] = useState(false);
  const autoProvisionedRef = useRef(false);
  const surfaceId = useSyncExternalStore(onSurfaceActivated, getActiveSurfaceId, getActiveSurfaceId);
  const optimisticNav = useOptimisticNavSelection();
  const activeWorkspace = useMemo(
    () => openedWorkspacesList.find((workspace) => workspace.id === activeWorkspaceId),
    [openedWorkspacesList, activeWorkspaceId],
  );

  const chiefWorkspace = useMemo(() => (
    findChiefAssistantWorkspace(openedWorkspacesList)
    ?? findChiefAssistantWorkspace(allAssistantWorkspacesList)
  ), [allAssistantWorkspacesList, openedWorkspacesList]);

  useEffect(() => {
    if (workspacesLoading || chiefWorkspace || autoProvisionedRef.current) {
      return;
    }
    autoProvisionedRef.current = true;
    void ensureChiefAssistantWorkspace(chiefConfig).catch(() => {
      autoProvisionedRef.current = false;
    });
  }, [chiefWorkspace, chiefConfig, workspacesLoading]);

  const handleOpenChiefChat = useCallback(async () => {
    if (openingChief) return;
    setOpeningChief(true);
    try {
      const workspace = chiefWorkspace ?? await ensureChiefAssistantWorkspace(chiefConfig);
      await openLatestAssistantSession(
        workspace,
        setActiveWorkspace,
        () => {
          notificationService.info(t('nav.sessions.defaultUnavailable'));
        },
        undefined,
        { ephemeral: true },
      );
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        notificationService.error(
          error instanceof Error ? error.message : t('nav.sessions.openFailed'),
          { duration: 4000 },
        );
      }
    } finally {
      setOpeningChief(false);
    }
  }, [chiefWorkspace, openingChief, chiefConfig, setActiveWorkspace, t]);

  if (chiefWorkspace) {
    const isActive = isWorkspaceBackedSessionGroupActive(chiefWorkspace, activeWorkspace);
    const isSelected = optimisticNav.topActionId
      ? false
      : optimisticNav.workspaceId
        ? optimisticNav.workspaceId === chiefWorkspace.id
        : isWorkspaceBackedSessionGroupSelected(chiefWorkspace, {
            activeTab,
            activeWorkspaceId,
            contentScope,
            surfaceId,
          });
    return (
      <WorkspaceItem
        workspace={chiefWorkspace}
        isChief
        isActive={isActive}
        isSelected={isSelected}
      />
    );
  }

  const currentEngine = chiefConfig?.engine || 'Standard';
  const engineLabel = localizeEngineLabel(currentEngine, tProfile);
  const chiefName = resolveChiefDisplayName(chiefConfig?.displayName, 'Chief 大助理');

  return (
    <NavigationPanelItem
      className="openbitfun-nav-panel__top-action-item openbitfun-nav-panel__chief-assistant-item"
      triggerClassName="openbitfun-nav-panel__top-action-btn"
      data-openbitfun-component="nav-panel"
      data-openbitfun-part="chiefAssistant"
      data-testid="nav-chief-assistant"
      selected={false}
      aria-label={chiefName}
      onClick={() => { void handleOpenChiefChat(); }}
      leading={(
        <span
          className="openbitfun-nav-panel__chief-assistant-avatar"
          data-openbitfun-component="nav-panel"
          data-openbitfun-part="chiefAssistant"
          aria-hidden="true"
        >
          <Crown size={14} />
        </span>
      )}
      actionContent={(
        <span className="openbitfun-nav-panel__chief-pinned-trailing">
          <span
            className="openbitfun-nav-panel__chief-engine-pill"
            data-openbitfun-component="nav-panel"
            data-openbitfun-part="chiefEnginePill"
            data-testid="nav-chief-engine-pill"
            title={engineLabel}
            aria-label={engineLabel}
          >
            <HarnessBrandIcon harnessKey={currentEngine} label={engineLabel} size={15} />
          </span>
          <Tooltip content={t('nav.assistants.configureChief')} placement="right" followCursor>
            <IconButton
              size="xs"
              variant="quiet"
              aria-label={t('nav.assistants.configureChief')}
              onClick={(event) => {
                event.stopPropagation();
                useNurseryStore.getState().openChief();
                openScene('assistant');
              }}
              icon={<SlidersHorizontal size={12} aria-hidden="true" />}
            />
          </Tooltip>
        </span>
      )}
    >
      <span className="openbitfun-nav-panel__chief-assistant-name">
        <span>{chiefName}</span>
        <span className="openbitfun-nav-panel__chief-tier-tag">L2</span>
      </span>
    </NavigationPanelItem>
  );
};

export default ChiefPinnedItem;
