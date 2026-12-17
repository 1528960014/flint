import { resolveAssistantName } from '@/shared/utils/assistantName';
import { Button, Icon, NumberBadge, PageHeader } from '@openbitfun/ui';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { CircleAlert, LoaderCircle, MessageSquare, Radar, SlidersHorizontal } from 'lucide-react';
import {
  GalleryEmpty,
  GalleryLayout,
  GalleryZone,
  GalleryGrid,
  GallerySkeleton,
} from '@/app/components/GalleryLayout';
import { AssistantAvatar } from '@/app/components/AssistantAvatar';
import {
  ensureChiefAssistantWorkspace,
  findChiefAssistantWorkspace,
  isChiefAssistantWorkspace,
  localizeEngineLabel,
  resolveChiefDisplayName,
  useSuperAgentStore,
} from '@/core/super-agent';
import { useSceneStore } from '@/app/stores/sceneStore';
import { confirmDanger } from '@/infrastructure/confirm-dialog';
import { useWorkspaceContext } from '@/infrastructure/contexts/WorkspaceContext';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import type { WorkspaceInfo } from '@/shared/types';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import AssistantCard from './AssistantCard';
import { useNurseryStore } from '../nurseryStore';
import './NurseryView.scss';
import './ChiefConfigPage.scss';

const log = createLogger('NurseryGallery');

const NurseryGallery: React.FC = () => {
  const { t } = useI18n('scenes/profile');
  const {
    allAssistantWorkspacesList: assistantWorkspacesList,
    openedWorkspaces,
    assistantWorkspaces,
    closeWorkspaceById,
    createAssistantWorkspace,
    deleteAssistantWorkspace,
    primaryAssistantWorkspaceId,
    error: workspaceError,
    loading: workspaceLoading,
    setActiveWorkspace,
    setPrimaryAssistantWorkspace,
  } = useWorkspaceContext();
  const { openAssistant, openChief } = useNurseryStore();
  const superAgentOverview = useSuperAgentStore((s) => s.overview);
  const ensureSuperAgentSubscribed = useSuperAgentStore((s) => s.ensureSubscribed);
  const notification = useNotification();
  const [creating, setCreating] = useState(false);

  useEffect(() => ensureSuperAgentSubscribed(), [ensureSuperAgentSubscribed]);

  const activeWorkerCountByAssistant = useMemo(() => {
    const counts = new Map<string, number>();
    for (const worker of superAgentOverview?.workers ?? []) {
      if (worker.status === 'starting' || worker.status === 'running' || worker.status === 'waiting') {
        counts.set(worker.leadAssistantId, (counts.get(worker.leadAssistantId) ?? 0) + 1);
      }
    }
    return counts;
  }, [superAgentOverview?.workers]);

  const chiefWorkspace = useMemo(
    () => findChiefAssistantWorkspace(assistantWorkspacesList),
    [assistantWorkspacesList],
  );

  const chiefDisplayName = useMemo(() => {
    if (chiefWorkspace) {
      return resolveAssistantName(
        chiefWorkspace,
        resolveChiefDisplayName(superAgentOverview?.chiefConfig.displayName, t('chief.title')),
      );
    }
    return resolveChiefDisplayName(superAgentOverview?.chiefConfig.displayName, t('chief.title'));
  }, [chiefWorkspace, superAgentOverview?.chiefConfig.displayName, t]);

  const chiefSubtitle = useMemo(() => {
    const vibe = chiefWorkspace?.identity?.vibe?.trim();
    const creature = chiefWorkspace?.identity?.creature?.trim();
    if (vibe && creature) return `${creature} · ${vibe}`;
    return vibe || creature || t('chief.spotlightSubtitle');
  }, [chiefWorkspace?.identity?.creature, chiefWorkspace?.identity?.vibe, t]);

  const handleChatWithAssistant = useCallback(async (workspace: WorkspaceInfo) => {
    try {
      const { openLatestAssistantSession } = await import(
        '@/app/components/NavPanel/sections/workspaces/openLatestAssistantSession'
      );
      await openLatestAssistantSession(workspace, setActiveWorkspace);
    } catch (error) {
      log.error('Failed to open assistant chat', error);
      notification.error(t('nursery.card.openFailed'));
    }
  }, [notification, setActiveWorkspace, t]);

  const handleChatWithChief = useCallback(async () => {
    try {
      const workspace = chiefWorkspace ?? await ensureChiefAssistantWorkspace(superAgentOverview?.chiefConfig);
      await handleChatWithAssistant(workspace);
    } catch (error) {
      log.error('Failed to open chief chat', error);
      notification.error(t('nursery.card.openFailed'));
    }
  }, [chiefWorkspace, handleChatWithAssistant, notification, superAgentOverview?.chiefConfig, t]);

  const handleOpenDashboard = useCallback(() => {
    useSceneStore.getState().openScene('super-agent');
  }, []);
  const assistantCreationPending = useRef(false);
  const [deletingWorkspaceId, setDeletingWorkspaceId] = useState<string | null>(null);
  const [settingPrimaryWorkspaceId, setSettingPrimaryWorkspaceId] = useState<string | null>(null);
  const [openingWorkspaceId, setOpeningWorkspaceId] = useState<string | null>(null);
  const [closingWorkspaceId, setClosingWorkspaceId] = useState<string | null>(null);

  const handleCreateAssistant = useCallback(async () => {
    if (assistantCreationPending.current) return;
    const scope = getActiveSurfaceScope();
    assistantCreationPending.current = true;
    try {
      setCreating(true);
      const newWorkspace = await createAssistantWorkspace();
      scope.assertCurrent('open newly created assistant');
      openAssistant(newWorkspace.id);
    } catch (e) {
      if (scope.isCurrent()) {
        log.error('Failed to create assistant workspace', e);
        notification.error(t('nursery.gallery.createFailed'));
      }
    } finally {
      assistantCreationPending.current = false;
      setCreating(false);
    }
  }, [createAssistantWorkspace, notification, openAssistant, t]);

  const sortedAssistantWorkspacesList = useMemo(
    () => {
      const peerAssistants = assistantWorkspacesList.filter(w => !isChiefAssistantWorkspace(w));
      const primary = peerAssistants.filter(w => w.id === primaryAssistantWorkspaceId);
      const secondary = peerAssistants.filter(w => w.id !== primaryAssistantWorkspaceId);
      return [...primary, ...secondary];
    },
    [assistantWorkspacesList, primaryAssistantWorkspaceId]
  );

  const handleSetPrimary = useCallback(async (workspace: WorkspaceInfo) => {
    if (settingPrimaryWorkspaceId || workspace.id === primaryAssistantWorkspaceId) return;
    setSettingPrimaryWorkspaceId(workspace.id);
    try {
      await setPrimaryAssistantWorkspace(workspace.id);
      notification.success(t('nursery.card.setPrimarySuccess'));
    } catch (e) {
      log.error('Failed to set primary assistant workspace', e);
      notification.error(t('nursery.card.setPrimaryFailed'));
    } finally {
      setSettingPrimaryWorkspaceId(null);
    }
  }, [
    notification,
    primaryAssistantWorkspaceId,
    setPrimaryAssistantWorkspace,
    settingPrimaryWorkspaceId,
    t,
  ]);

  const handleDeleteRequest = useCallback(async (workspace: WorkspaceInfo) => {
    if (deletingWorkspaceId) return;
    const name = resolveAssistantName(workspace, t('shared:agents.Claw'));
    const confirmed = await confirmDanger(
      t('nursery.card.deleteConfirmTitle'),
      t('nursery.card.deleteConfirmMessage', { name }),
      {
        confirmText: t('nursery.card.deleteConfirm'),
        cancelText: t('nursery.card.deleteCancel'),
      },
    );
    if (!confirmed) return;

    setDeletingWorkspaceId(workspace.id);
    try {
      await deleteAssistantWorkspace(workspace.id);
    } catch (e) {
      log.error('Failed to delete assistant workspace', e);
      notification.error(t('nursery.card.deleteFailed'));
    } finally {
      setDeletingWorkspaceId(null);
    }
  }, [deleteAssistantWorkspace, deletingWorkspaceId, notification, t]);

  const handleOpenAssistant = useCallback(async (workspace: WorkspaceInfo) => {
    if (openingWorkspaceId) return;
    setOpeningWorkspaceId(workspace.id);
    try {
      await setActiveWorkspace(workspace.id);
    } catch (error) {
      log.error('Failed to open assistant workspace', error);
      notification.error(t('nursery.card.openFailed'));
    } finally {
      setOpeningWorkspaceId(null);
    }
  }, [notification, openingWorkspaceId, setActiveWorkspace, t]);

  const handleCloseAssistant = useCallback(async (workspace: WorkspaceInfo) => {
    if (closingWorkspaceId) return;
    setClosingWorkspaceId(workspace.id);
    try {
      await closeWorkspaceById(workspace.id);
    } catch (error) {
      log.error('Failed to close assistant workspace', error);
      notification.error(t('nursery.card.closeFailed'));
    } finally {
      setClosingWorkspaceId(null);
    }
  }, [closeWorkspaceById, closingWorkspaceId, notification, t]);

  return (
    <GalleryLayout
      className="nursery-gallery"
      data-openbitfun-component="nursery-gallery"
      data-openbitfun-part="root"
    >
      <PageHeader
        className="nursery-gallery__header"
        level={2}
        size="display"
        align="start"
        title={t('nursery.gallery.title')}
        description={t('nursery.gallery.subtitle')}
      />

      <div className="gallery-zones" data-openbitfun-component="nursery-gallery" data-openbitfun-part="content">
        <GalleryZone
          id="nursery-chief-zone"
          className="nursery-gallery__chief-zone"
          title={t('chief.zoneTitle')}
        >
          <section className="chief-spotlight" data-openbitfun-component="nursery-gallery" data-openbitfun-part="spotlight" data-testid="nursery-chief-spotlight">
            <div className="chief-spotlight__header">
              <div className="chief-spotlight__identity">
                <span className="chief-spotlight__avatar" aria-hidden="true">
                  {chiefWorkspace ? (
                    <AssistantAvatar
                      presetId={chiefWorkspace.identity?.avatar?.trim()}
                      emoji={chiefWorkspace.identity?.emoji?.trim()}
                      stableKey={chiefWorkspace.assistantId || chiefWorkspace.id}
                      name={chiefDisplayName}
                      size={44}
                    />
                  ) : (
                    <Radar size={22} />
                  )}
                </span>
                <div className="chief-spotlight__copy">
                  <div className="chief-spotlight__title-row">
                    <h3 className="chief-spotlight__name">{chiefDisplayName}</h3>
                    <span className="acp-settings-hero__pill acp-settings-hero__pill--accent">
                      {t('chief.tierBadge')}
                    </span>
                    <span className="acp-settings-hero__pill">
                      {localizeEngineLabel(superAgentOverview?.chiefConfig.engine, t)}
                    </span>
                  </div>
                  <p className="chief-spotlight__desc">{chiefSubtitle}</p>
                </div>
              </div>
              <div className="chief-spotlight__actions" data-openbitfun-component="nursery-gallery" data-openbitfun-part="spotlightActions">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => { void handleChatWithChief(); }}
                  data-testid="nursery-chief-start-chat"
                >
                  <MessageSquare size={14} aria-hidden="true" />
                  <span>{t('chief.actions.startChat', { defaultValue: '直接对话' })}</span>
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={handleOpenDashboard}
                  data-testid="nursery-chief-open-dashboard"
                >
                  <Radar size={14} aria-hidden="true" />
                  <span>{t('chief.actions.openDashboard')}</span>
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={openChief}
                  data-testid="nursery-chief-configure"
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  <span>{t('chief.actions.configureChief')}</span>
                </Button>
              </div>
            </div>
            <div className="chief-spotlight__metrics" data-openbitfun-component="nursery-gallery" data-openbitfun-part="spotlightMetrics">
              <div className="chief-spotlight__metric">
                <span className="chief-spotlight__metric-label">{t('chief.metrics.writeSlots')}</span>
                <span className="chief-spotlight__metric-value">
                  {superAgentOverview?.poolStats.activeWriteWorkers ?? 0}
                  {' / '}
                  {superAgentOverview?.poolStats.maxConcurrentWriteWorkers ?? 4}
                </span>
              </div>
              <div className="chief-spotlight__metric">
                <span className="chief-spotlight__metric-label">{t('chief.metrics.pendingApprovals')}</span>
                <span className="chief-spotlight__metric-value">
                  {superAgentOverview?.poolStats.pendingApprovals ?? 0}
                </span>
              </div>
              <div className="chief-spotlight__metric">
                <span className="chief-spotlight__metric-label">{t('chief.metrics.activeAlerts')}</span>
                <span className="chief-spotlight__metric-value">
                  {superAgentOverview?.poolStats.activeAlerts ?? 0}
                </span>
              </div>
              <div className="chief-spotlight__metric">
                <span className="chief-spotlight__metric-label">{t('chief.metrics.vectorSearch')}</span>
                <span className="chief-spotlight__metric-value">
                  {superAgentOverview?.vectorConfig.enabled
                    ? t('chief.metrics.vectorOn')
                    : t('chief.metrics.vectorFtsOnly')}
                </span>
              </div>
            </div>
          </section>
        </GalleryZone>

        <GalleryZone
          id="nursery-assistants-zone"
          className="nursery-gallery__assistant-zone"
          title={t('nursery.gallery.assistantsTitle')}
          titleAdornment={<NumberBadge value={sortedAssistantWorkspacesList.length} />}
          tools={(
            <Button
              type="button"
              variant="primary"
              size="sm"
              data-testid="nursery-create-assistant-btn"
              onClick={handleCreateAssistant}
              disabled={creating}
              aria-busy={creating}
            >
              {creating ? (
                <LoaderCircle className="nursery-spinning" size={15} aria-hidden="true" />
              ) : (
                <Icon name="plus" size="sm" aria-hidden="true" />
              )}
              <span>
                {t(creating ? 'nursery.gallery.creating' : 'nursery.gallery.newAssistant')}
              </span>
            </Button>
          )}
        >
          {workspaceLoading && sortedAssistantWorkspacesList.length === 0 ? (
            <GallerySkeleton
              count={3}
              cardHeight={152}
              className="nursery-gallery__skeleton"
            />
          ) : workspaceError && sortedAssistantWorkspacesList.length === 0 ? (
            <GalleryEmpty
              icon={{ glyph: CircleAlert }}
              message={t('nursery.gallery.loadFailed')}
              isError
              className="nursery-gallery__empty"
              testId="nursery-gallery-error"
            />
          ) : sortedAssistantWorkspacesList.length === 0 ? (
            <GalleryEmpty
              icon={{ name: 'user' }}
              message={(
                <>
                  <strong>{t('nursery.gallery.emptyTitle')}</strong>
                  <small>{t('nursery.gallery.emptySubtitle')}</small>
                </>
              )}
              action={(
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={handleCreateAssistant}
                  disabled={creating}
                  leadingIcon={<Icon name="plus" size="sm" aria-hidden="true" />}
                >

                  {t('nursery.gallery.newAssistant')}
                </Button>
              )}
              className="nursery-gallery__empty"
              testId="nursery-gallery-empty"
            />
          ) : (
            <GalleryGrid
              className="nursery-gallery__assistant-grid"
              role="list"
            >
              {sortedAssistantWorkspacesList.map((workspace, i) => {
                const isPrimary = workspace.id === primaryAssistantWorkspaceId;
                const isOpened = openedWorkspaces.has(workspace.id);
                return (
                  <AssistantCard
                    key={workspace.id}
                    workspace={workspace}
                    isPrimary={isPrimary}
                    activeWorkerCount={
                      activeWorkerCountByAssistant.get(workspace.id)
                      ?? (workspace.assistantId ? activeWorkerCountByAssistant.get(workspace.assistantId) : undefined)
                      ?? 0
                    }
                    isDeleting={deletingWorkspaceId === workspace.id}
                    isSettingPrimary={settingPrimaryWorkspaceId === workspace.id}
                    isOpening={openingWorkspaceId === workspace.id}
                    isClosing={closingWorkspaceId === workspace.id}
                    onOpen={isOpened ? undefined : () => { void handleOpenAssistant(workspace); }}
                    onClose={isOpened ? () => { void handleCloseAssistant(workspace); } : undefined}
                    onChat={() => { void handleChatWithAssistant(workspace); }}
                    closeDisabledReason={assistantWorkspaces === null ? t('common:nav.workspaces.closeAssistantUnsupported') : undefined}
                    onClick={() => openAssistant(workspace.id)}
                    onDelete={isPrimary ? undefined : () => { void handleDeleteRequest(workspace); }}
                    onSetPrimary={isPrimary ? undefined : () => { void handleSetPrimary(workspace); }}
                    style={{ '--surface-stagger-index': i } as React.CSSProperties}
                  />
                );
              })}
              {sortedAssistantWorkspacesList.length < 3 ? (
                <div
                  className={[
                    'nursery-gallery__create-card',
                    sortedAssistantWorkspacesList.length === 1
                      && sortedAssistantWorkspacesList[0].id === primaryAssistantWorkspaceId
                      && 'nursery-gallery__create-card--tall',
                  ].filter(Boolean).join(' ')}
                  role="listitem"
                  data-openbitfun-component="nursery-gallery"
                  data-openbitfun-part="createCard"
                >
                  <Button
                    className="nursery-gallery__create-button"
                    variant="fill"
                    labelBehavior="static"
                    leadingIcon={<Icon name="plus" size="lg" aria-hidden="true" />}
                    onClick={handleCreateAssistant}
                    loading={creating}
                    disabled={creating}
                  >
                    {t(creating ? 'nursery.gallery.creating' : 'nursery.gallery.newAssistant')}
                  </Button>
                </div>
              ) : null}
            </GalleryGrid>
          )}
        </GalleryZone>
      </div>
    </GalleryLayout>
  );
};

export default NurseryGallery;
