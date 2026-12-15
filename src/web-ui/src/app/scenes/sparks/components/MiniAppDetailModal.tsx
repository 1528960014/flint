import { OverflowText,
  Button,
  Icon,
  StatusPill,
  ScrollArea,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogHeading,
  DialogTitle,
} from '@openbitfun/ui';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, Cpu, Database, FolderKanban, Image as ImageIcon, Pencil, Play, RotateCcw, ShieldCheck, Square } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { isImeOwnedKeyboardEvent } from '@/shared/utils/ime';
import { getMiniAppShowcaseAsset, isSkeuoIcon, renderMiniAppIcon } from '../utils/miniAppIcons';
import { MiniAppDetailPage } from './MiniAppDetailPage';
import { MiniAppNavigationAction } from './MiniAppNavigationAction';
import { SparkRuntimePanel } from './SparkRuntimePanel';
import { pickLocalizedString, pickLocalizedTags } from '../utils/pickLocalizedString';
import {
  projectMiniAppDetailCapabilities,
  projectSpark3Capabilities,
  resolveMiniAppDetailSource,
  type MiniAppDetailCapability,
  type MiniAppDetailSource,
  type Spark3CapabilitiesSummary,
  type SparkBusPermissionFlag,
} from './miniAppDetailPresentation';
import type { SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';
import './MiniAppDetailModal.scss';

interface MiniAppDetailModalProps {
  presentation?: 'dialog' | 'page';
  app: SparkMeta | null;
  isActive: boolean;
  isCustomizing: boolean;
  onClose: () => void;
  onOpen: (appId: string, trigger?: HTMLElement) => void;
  launchActions?: React.ReactNode;
  systemAppActions?: React.ReactNode;
  onDelete: (appId: string, trigger?: HTMLElement) => void;
  onStop?: (appId: string) => void | Promise<void>;
  onRename?: (appId: string, nextName: string | null) => void | Promise<void>;
  onChangeIcon?: (app: SparkMeta) => void;
}

interface DetailSnapshot {
  app: SparkMeta;
  isActive: boolean;
  isCustomizing: boolean;
}

type Translate = (key: string, params?: Record<string, unknown>) => string;

function capabilityIcon(capability: MiniAppDetailCapability): React.ReactNode {
  switch (capability.kind) {
    case 'ai': return <Icon name="spark" size="lg" />;
    case 'workspace': return <FolderKanban size={28} strokeWidth={1.6} />;
    case 'export': return <Icon name="arrow-down" size="lg" />;
    case 'shell': return <Icon name="terminal" size="lg" />;
    case 'network': return <Icon name="browser" size="lg" />;
    case 'worker': return <Cpu size={28} strokeWidth={1.6} />;
    case 'storage': return <Database size={28} strokeWidth={1.6} />;
    case 'desktop': return <Bot size={28} strokeWidth={1.6} />;
    case 'controlled': return <ShieldCheck size={28} strokeWidth={1.6} />;
    case 'instant': return <Play size={28} strokeWidth={1.6} />;
    case 'surface':
    default:
      return <Icon name="floating-window" size="lg" />;
  }
}

function capabilityCopy(
  capability: MiniAppDetailCapability,
  t: Translate,
): { title: string; description: string } {
  switch (capability.kind) {
    case 'ai':
      return {
        title: t('detail.capabilities.ai.title'),
        description: t('detail.capabilities.ai.description'),
      };
    case 'workspace':
      return {
        title: t('detail.capabilities.workspace.title'),
        description: t('detail.capabilities.workspace.description'),
      };
    case 'export':
      return {
        title: t('detail.capabilities.export.title'),
        description: t('detail.capabilities.export.description'),
      };
    case 'shell':
      return {
        title: t('detail.capabilities.shell.title'),
        description: t('detail.capabilities.shell.description', { commands: capability.value ?? '' }),
      };
    case 'network':
      return {
        title: t('detail.capabilities.network.title'),
        description: t('detail.capabilities.network.description', { count: capability.count ?? 0 }),
      };
    case 'worker':
      return {
        title: t('detail.capabilities.worker.title'),
        description: t('detail.capabilities.worker.description'),
      };
    case 'storage':
      return {
        title: t('detail.capabilities.storage.title'),
        description: t('detail.capabilities.storage.description'),
      };
    case 'desktop':
      return {
        title: t('detail.capabilities.desktop.title'),
        description: t('detail.capabilities.desktop.description', { count: capability.count ?? 0 }),
      };
    case 'controlled':
      return {
        title: t('detail.capabilities.controlled.title'),
        description: t('detail.capabilities.controlled.description'),
      };
    case 'instant':
      return {
        title: t('detail.capabilities.instant.title'),
        description: t('detail.capabilities.instant.description'),
      };
    case 'surface':
    default:
      return {
        title: t('detail.capabilities.surface.title'),
        description: t('detail.capabilities.surface.description'),
      };
  }
}

function sourceLabel(source: MiniAppDetailSource, t: Translate): string {
  switch (source) {
    case 'builtin': return t('detail.source.builtin');
    case 'installed':
    default:
      return t('detail.source.installed');
  }
}

function surfaceKindLabel(surface: SparkSurfaceKind, t: Translate): string {
  switch (surface) {
    case 'stage': return t('detail.spark3.surfaces.stage');
    case 'tile': return t('detail.spark3.surfaces.tile');
    case 'pip': return t('detail.spark3.surfaces.pip');
    case 'island': return t('detail.spark3.surfaces.island');
    case 'sidebar_widget': return t('detail.spark3.surfaces.sidebar_widget');
    case 'command': return t('detail.spark3.surfaces.command');
  }
}

function busPermissionLabel(flag: SparkBusPermissionFlag, t: Translate): string {
  switch (flag) {
    case 'flint.items': return t('detail.spark3.bus.items');
    case 'flint.workspace': return t('detail.spark3.bus.workspace');
    case 'schedule': return t('detail.spark3.bus.schedule');
    case 'db': return t('detail.spark3.bus.db');
  }
}

const Spark3CapabilitiesSection: React.FC<{
  summary: Spark3CapabilitiesSummary;
  variant: 'page' | 'dialog';
  t: Translate;
}> = ({ summary, variant, t }) => {
  if (!summary.hasAny) return null;

  const content = (
    <div className="miniapp-detail-spark3" data-testid="miniapp-detail-spark3">
      {summary.surfaces.length > 0 ? (
        <div className="miniapp-detail-spark3__group">
          <span className="miniapp-detail-spark3__label">{t('detail.spark3.surfacesLabel')}</span>
          <div className="miniapp-detail-spark3__pills">
            {summary.surfaces.map((surface) => (
              <StatusPill key={surface} tone="neutral">
                {surfaceKindLabel(surface, t)}
              </StatusPill>
            ))}
          </div>
        </div>
      ) : null}

      {summary.backgroundAudio || summary.mediaWebview || summary.busPermissions.length > 0 ? (
        <div className="miniapp-detail-spark3__group">
          <span className="miniapp-detail-spark3__label">{t('detail.spark3.runtimeFlagsLabel')}</span>
          <div className="miniapp-detail-spark3__pills">
            {summary.backgroundAudio ? (
              <StatusPill tone="info">{t('detail.spark3.flags.backgroundAudio')}</StatusPill>
            ) : null}
            {summary.mediaWebview ? (
              <StatusPill tone="info">
                {summary.mediaDomains.length > 0
                  ? t('detail.spark3.flags.mediaWebviewScoped', { domains: summary.mediaDomains.join(', ') })
                  : t('detail.spark3.flags.mediaWebview')}
              </StatusPill>
            ) : null}
            {summary.busPermissions.map((flag) => (
              <StatusPill key={flag} tone="warning">
                {busPermissionLabel(flag, t)}
              </StatusPill>
            ))}
          </div>
        </div>
      ) : null}

      {summary.agentTools.length > 0 ? (
        <div className="miniapp-detail-spark3__group">
          <span className="miniapp-detail-spark3__label">
            {t('detail.spark3.agentToolsLabel', { count: summary.agentTools.length })}
          </span>
          <ul className="miniapp-detail-spark3__tools">
            {summary.agentTools.map((tool) => (
              <li key={tool.name} className="miniapp-detail-spark3__tool">
                <code className="miniapp-detail-spark3__tool-name">{tool.name}</code>
                {tool.description ? (
                  <span className="miniapp-detail-spark3__tool-desc">{tool.description}</span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {summary.commands.length > 0 ? (
        <div className="miniapp-detail-spark3__group">
          <span className="miniapp-detail-spark3__label">
            {t('detail.spark3.commandsLabel', { count: summary.commands.length })}
          </span>
          <div className="miniapp-detail-spark3__pills">
            {summary.commands.map((cmd) => (
              <StatusPill key={cmd.id} tone="neutral">
                {cmd.title}
              </StatusPill>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );

  if (variant === 'page') {
    return (
      <section className="miniapp-detail-page__section">
        <h2 className="miniapp-detail-page__section-title">{t('detail.spark3.title')}</h2>
        {content}
      </section>
    );
  }

  return (
    <section
      className="miniapp-detail-modal__spark3"
      data-openbitfun-component="mini-app-detail-modal"
      data-openbitfun-part="spark3"
    >
      <h4 className="miniapp-detail-modal__section-title">{t('detail.spark3.title')}</h4>
      {content}
    </section>
  );
};

const MiniAppDetailModal: React.FC<MiniAppDetailModalProps> = ({
  presentation = 'dialog',
  app,
  isActive,
  isCustomizing,
  onClose,
  onOpen,
  launchActions,
  systemAppActions,
  onDelete,
  onStop,
  onRename,
  onChangeIcon,
}) => {
  const { t, currentLanguage } = useI18n('scenes/spark');
  const snapshotRef = useRef<DetailSnapshot | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const titleRenameCommittedRef = useRef(false);

  useEffect(() => {
    setEditingTitle(false);
  }, [app?.id]);

  useEffect(() => {
    if (editingTitle) {
      titleRenameCommittedRef.current = false;
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  if (app) {
    snapshotRef.current = {
      app,
      isActive,
      isCustomizing,
    };
  }

  const snapshot = app
    ? { app, isActive, isCustomizing }
    : snapshotRef.current;

  const displayedApp = snapshot?.app;
  const capabilities = useMemo(
    () => displayedApp ? projectMiniAppDetailCapabilities(displayedApp) : [],
    [displayedApp],
  );
  const spark3Summary = useMemo(
    () => displayedApp ? projectSpark3Capabilities(displayedApp) : null,
    [displayedApp],
  );

  if (!displayedApp || !snapshot) return null;

  const localizedName = pickLocalizedString(displayedApp, currentLanguage, 'name');
  const localizedDescription = pickLocalizedString(displayedApp, currentLanguage, 'description');
  const localizedTags = pickLocalizedTags(displayedApp, currentLanguage);
  const source = resolveMiniAppDetailSource(displayedApp.id);
  const version = displayedApp.version;
  const statusCopy = snapshot.isCustomizing
    ? t('detail.status.customizing')
    : snapshot.isActive
      ? t('detail.status.running')
      : t('detail.status.installed');

  if (presentation === 'page') {
    if (!app) return null;
    const showcase = getMiniAppShowcaseAsset(displayedApp.id);
    const hasCustomName = Boolean(displayedApp.display_name?.trim());
    const cancelTitleRename = () => {
      titleRenameCommittedRef.current = true;
      setEditingTitle(false);
    };
    const commitTitleRename = () => {
      if (titleRenameCommittedRef.current) return;
      titleRenameCommittedRef.current = true;
      const trimmed = draftTitle.trim();
      setEditingTitle(false);
      if (!onRename || !trimmed || trimmed === localizedName) return;
      void onRename(displayedApp.id, trimmed);
    };
    const titleSlot = onRename ? (
      <div className="miniapp-detail-page__title-editable">
        {editingTitle ? (
          <input
            ref={titleInputRef}
            type="text"
            className="miniapp-detail-page__title-input"
            value={draftTitle}
            maxLength={64}
            placeholder={t('card.renamePlaceholder')}
            aria-label={t('card.rename')}
            onChange={(event) => setDraftTitle(event.target.value)}
            onBlur={commitTitleRename}
            onKeyDown={(event) => {
              if (isImeOwnedKeyboardEvent(event)) return;
              if (event.key === 'Enter') {
                event.preventDefault();
                commitTitleRename();
              } else if (event.key === 'Escape') {
                event.preventDefault();
                cancelTitleRename();
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="miniapp-detail-page__title-trigger"
            title={t('card.rename')}
            onClick={() => {
              setDraftTitle(localizedName);
              setEditingTitle(true);
            }}
          >
            <h1 className="miniapp-detail-page__title">{localizedName}</h1>
            <Pencil size={14} className="miniapp-detail-page__title-edit-icon" aria-hidden="true" />
          </button>
        )}
        {hasCustomName && !editingTitle ? (
          <button
            type="button"
            className="miniapp-detail-page__title-reset"
            onClick={() => void onRename(displayedApp.id, null)}
          >
            <RotateCcw size={11} aria-hidden="true" />
            <span>{t('card.resetName')}</span>
          </button>
        ) : null}
      </div>
    ) : undefined;
    const detailIconNode = renderMiniAppIcon(
      displayedApp.icon || 'box',
      isSkeuoIcon(displayedApp.icon) ? 56 : 40,
    );
    const interactiveIcon = onChangeIcon ? (
      <button
        type="button"
        className="miniapp-detail-page__icon-trigger"
        title={t('card.changeIcon')}
        aria-label={t('card.changeIcon')}
        onClick={() => onChangeIcon(displayedApp)}
      >
        {detailIconNode}
        <span className="miniapp-detail-page__icon-badge" aria-hidden="true">
          <Icon glyph={ImageIcon} size="2xs" />
        </span>
      </button>
    ) : detailIconNode;
    return (
      <MiniAppDetailPage
        title={localizedName}
        titleSlot={titleSlot}
        description={localizedDescription}
        icon={interactiveIcon}
        badges={<>
          <StatusPill tone="neutral">{sourceLabel(source, t)}</StatusPill>
          <StatusPill tone="neutral">v{version}</StatusPill>
          {localizedTags.map(tag => <StatusPill key={tag} tone="neutral">{tag}</StatusPill>)}
        </>}
        actions={<>
          <MiniAppNavigationAction appId={displayedApp.id} />
          {systemAppActions}
          {launchActions ?? <Button variant="outline" size="sm" onClick={event => onOpen(displayedApp.id, event.currentTarget)}>
            {t('detail.start')}
          </Button>}
          {snapshot.isActive && onStop && <Button variant="outline" size="sm" onClick={() => void onStop(displayedApp.id)}>
            {t('detail.stop')}
          </Button>}
          <Button variant="outline" tone="danger" size="sm" onClick={event => onDelete(displayedApp.id, event.currentTarget)}>{t('detail.uninstall')}</Button>
        </>}
        preview={showcase ? <img
          className="miniapp-detail-page__showcase"
          src={showcase}
          width={1280}
          height={720}
          loading="lazy"
          decoding="async"
          alt={t('library.showcaseAlt', { name: localizedName })}
        /> : undefined}
      >
        <section className="miniapp-detail-page__section">
          <h2 className="miniapp-detail-page__section-title">{t('detail.highlights')}</h2>
          <ul className="miniapp-detail-page__capabilities">
            {capabilities.map(capability => {
              const copy = capabilityCopy(capability, t);
              return <li key={capability.kind} className="miniapp-detail-page__capability">
                <span className="miniapp-detail-page__capability-icon" aria-hidden="true">{capabilityIcon(capability)}</span>
                <span className="miniapp-detail-page__capability-copy">
                  <strong className="miniapp-detail-page__label">{copy.title}</strong>
                  <span className="miniapp-detail-page__copy">{copy.description}</span>
                </span>
              </li>;
            })}
          </ul>
        </section>
        {spark3Summary ? (
          <Spark3CapabilitiesSection summary={spark3Summary} variant="page" t={t} />
        ) : null}
        <section className="miniapp-detail-page__section">
          <h2 className="miniapp-detail-page__section-title">{t('detail.information')}</h2>
          <dl className="miniapp-detail-page__information">
            <div className="miniapp-detail-page__information-row"><dt>{t('detail.versionLabel')}</dt><dd>v{version}</dd></div>
            <div className="miniapp-detail-page__information-row"><dt>{t('detail.sourceLabel')}</dt><dd>{sourceLabel(source, t)}</dd></div>
            <div className="miniapp-detail-page__information-row"><dt>{t('detail.statusLabel')}</dt><dd>{statusCopy}</dd></div>
          </dl>
        </section>
        <SparkRuntimePanel app={displayedApp} />
      </MiniAppDetailPage>
    );
  }

  return (
    <Dialog
      open={Boolean(app)}
      onOpenChange={(nextOpen) => { if (!nextOpen) onClose(); }}
      size="2xl"
      className="miniapp-detail-dialog"
      data-testid="miniapp-detail-dialog"
    >
      <DialogHeader className="miniapp-detail-dialog__header">
        <DialogHeading className="miniapp-detail-dialog__heading">
          <DialogTitle className="miniapp-detail-dialog__title" data-testid="miniapp-detail-title">
            {localizedName}
          </DialogTitle>
          <span className="miniapp-detail-modal__source-badge" data-testid="miniapp-detail-source">
            {sourceLabel(source, t)}
          </span>
        </DialogHeading>
        <DialogClose data-testid="miniapp-detail-close" />
      </DialogHeader>
      <DialogBody className="miniapp-detail-dialog__body" inset="none">
        <ScrollArea
          className="miniapp-detail-modal"
          data-openbitfun-component="mini-app-detail-modal"
          data-openbitfun-part="root"
          data-openbitfun-state={[
            snapshot.isActive && 'running',
            snapshot.isCustomizing && 'customizing',
          ].filter(Boolean).join(' ') || undefined}
          data-openbitfun-source={source}
          data-miniapp-id={displayedApp.id}
        >
        <section className="miniapp-detail-modal__hero" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="hero">
          <div className="miniapp-detail-modal__icon-stage" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="iconStage">
            <div className="miniapp-detail-modal__icon" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="icon">
              {renderMiniAppIcon(displayedApp.icon || 'box', 72)}
            </div>
            {snapshot.isActive ? (
              <span
                className="miniapp-detail-modal__activity-dot"
                aria-label={t('detail.activity.running')}
                data-testid="miniapp-detail-activity"
              />
            ) : null}
          </div>

          <div className="miniapp-detail-modal__summary" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="summary">
            <div className="miniapp-detail-modal__identity">
              <h3 className="miniapp-detail-modal__name">{localizedName}</h3>
              <span className="miniapp-detail-modal__version" data-testid="miniapp-detail-version">v{version}</span>
            </div>
            {localizedDescription.trim() ? (
              <p className="miniapp-detail-modal__description" data-testid="miniapp-detail-description">
                {localizedDescription.trim()}
              </p>
            ) : null}
            {localizedTags.length ? (
              <div className="miniapp-detail-modal__tags" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="tags">
                {localizedTags.map((tag) => (
                  <span key={tag} className="miniapp-detail-modal__tag">{tag}</span>
                ))}
              </div>
            ) : null}
          </div>
        </section>

        <section className="miniapp-detail-modal__highlights" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="highlights">
          <h4 className="miniapp-detail-modal__section-title">{t('detail.highlights')}</h4>
          <div className="miniapp-detail-modal__highlight-grid">
            {capabilities.map((capability) => {
              const copy = capabilityCopy(capability, t);
              return (
                <div
                  key={capability.kind}
                  className="miniapp-detail-modal__highlight"
                  data-openbitfun-component="mini-app-detail-modal"
                  data-openbitfun-part="highlight"
                  data-capability={capability.kind}
                  data-testid="miniapp-detail-capability"
                >
                  <span className="miniapp-detail-modal__highlight-icon" aria-hidden="true">
                    {capabilityIcon(capability)}
                  </span>
                  <span className="miniapp-detail-modal__highlight-copy">
                    <strong><OverflowText>{copy.title}</OverflowText></strong>
                    <OverflowText className="miniapp-detail-modal__highlight-description" lines={2}>
                      {copy.description}
                    </OverflowText>
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        {spark3Summary ? (
          <Spark3CapabilitiesSection summary={spark3Summary} variant="dialog" t={t} />
        ) : null}

        <SparkRuntimePanel app={displayedApp} className="miniapp-detail-modal__runtime" />

        </ScrollArea>
      </DialogBody>
      <DialogFooter
        separator
        className="miniapp-detail-modal__footer"
        data-openbitfun-component="mini-app-detail-modal"
        data-openbitfun-part="footer"
      >
          <div className="miniapp-detail-modal__status" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="status">
            <Icon name="check-circle" size="lg" aria-hidden="true" />
            <span data-testid="miniapp-detail-status">{statusCopy}</span>
          </div>
          <div className="miniapp-detail-modal__actions" data-openbitfun-component="mini-app-detail-modal" data-openbitfun-part="actions">
            <MiniAppNavigationAction appId={displayedApp.id} />
            {snapshot.isActive && onStop ? (
              <Button
                variant="outline"
                size="md"
                className="miniapp-detail-modal__stop"
                onClick={() => void onStop(displayedApp.id)}
                data-testid="miniapp-detail-stop"
                leadingIcon={<Square size={17} />}
              >

                {t('detail.stop')}
              </Button>
            ) : null}
            {launchActions ?? <Button
              variant="primary"
              size="md"
              className="miniapp-detail-modal__primary"
              onClick={event => onOpen(displayedApp.id, event.currentTarget)}
              data-testid="miniapp-detail-primary-action"
              leadingIcon={<Play size={18} fill="currentColor" strokeWidth={0} />}
            >

              {snapshot.isActive ? t('detail.open') : t('detail.start')}
            </Button>}
            {systemAppActions}
            <Button
              variant="outline"
              size="md"
              className="miniapp-detail-modal__delete"
              onClick={event => onDelete(displayedApp.id, event.currentTarget)}
              data-testid="miniapp-detail-delete"
              leadingIcon={<Icon name="delete" size="lg" style={{ width: 18, height: 18 }} />}
            >

              {t('detail.delete')}
            </Button>
          </div>
      </DialogFooter>
    </Dialog>
  );
};

export default MiniAppDetailModal;
export type { MiniAppDetailModalProps };

export function MiniAppInstalledDetailPage(props: Omit<MiniAppDetailModalProps, 'presentation'>) {
  return <MiniAppDetailModal {...props} presentation="page" />;
}
