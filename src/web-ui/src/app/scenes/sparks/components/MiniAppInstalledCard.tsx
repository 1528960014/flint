import { Icon, MenuPopover, StatusPill, type StatusPillTone } from '@openbitfun/ui';
import { ExternalLink, Image as ImageIcon, Info, MonitorDown, MoreHorizontal, Pencil, Pin, RotateCcw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useI18n } from '@/infrastructure/i18n';
import { isImeOwnedKeyboardEvent } from '@/shared/utils/ime';
import { renderMiniAppIcon } from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import {
  formatSparkRelativeTime,
  resolveSparkIconKind,
  resolveSparkIconPalette,
} from '../utils/sparkCardVisuals';
import { useSparkLibraryPin } from '../useSparkLibraryPin';
import type { SparkViewMode } from '../sparkLibraryPrefsStore';
import './MiniAppInstalledCard.scss';

export interface MiniAppLibraryStatus {
  label: string;
  tone: StatusPillTone;
}

interface MiniAppInstalledCardProps {
  app: MiniAppMeta;
  itemKey: string;
  statuses: MiniAppLibraryStatus[];
  viewMode?: SparkViewMode;
  lastOpenedAt?: number;
  isPinnedCard?: boolean;
  isRunning?: boolean;
  onOpenDetails: () => void;
  onLaunch: (trigger?: HTMLElement) => void;
  onLaunchWindow?: (trigger?: HTMLElement) => void;
  onRename?: (nextName: string | null) => Promise<void> | void;
  onChangeIcon?: () => void;
  onAddToSystem: () => Promise<void>;
  onDelete: (trigger?: HTMLElement) => void;
  systemAppSupported: boolean;
  launchDisabled?: boolean;
  launchDisabledReason?: string;
  busy?: boolean;
}

export default function MiniAppInstalledCard({
  app,
  itemKey,
  statuses,
  viewMode = 'grid',
  lastOpenedAt,
  isPinnedCard,
  isRunning,
  onOpenDetails,
  onLaunch,
  onLaunchWindow,
  onRename,
  onChangeIcon,
  onAddToSystem,
  onDelete,
  systemAppSupported,
  launchDisabled,
  launchDisabledReason,
  busy,
}: MiniAppInstalledCardProps) {
  const { t, currentLanguage } = useI18n('scenes/spark');
  const { pinned, toggle } = useSparkLibraryPin(app.id);
  const menuId = useId();
  const moreTriggerRef = useRef<HTMLButtonElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addingToSystem, setAddingToSystem] = useState(false);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState('');
  const addingToSystemRef = useRef(false);
  const renamingCommittedRef = useRef(false);

  const actionsDisabled = Boolean(busy || addingToSystem);
  const name = pickLocalizedString(app, currentLanguage, 'name');
  const description = pickLocalizedString(app, currentLanguage, 'description');
  const hasCustomName = Boolean(app.display_name?.trim());
  const nonRunningStatuses = statuses.filter(
    (status) =>
      (status.tone === 'info' || status.tone === 'accent' || status.tone === 'warning')
      && !(isRunning && status.tone === 'info'),
  );
  const palette = resolveSparkIconPalette(app);
  const iconKind = resolveSparkIconKind(app.icon);
  const iconRenderSize = iconKind === 'skeuo'
    ? (viewMode === 'list' ? 36 : 44)
    : (viewMode === 'list' ? 20 : 22);
  const metaLabel = lastOpenedAt
    ? formatSparkRelativeTime(lastOpenedAt, currentLanguage)
    : `v${app.version ?? 1}`;

  useEffect(() => {
    if (editingName) {
      renamingCommittedRef.current = false;
      requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [editingName]);

  const startRename = () => {
    if (!onRename || actionsDisabled) return;
    setDraftName(name);
    setEditingName(true);
  };

  const cancelRename = () => {
    renamingCommittedRef.current = true;
    setEditingName(false);
  };

  const commitRename = () => {
    if (renamingCommittedRef.current) return;
    renamingCommittedRef.current = true;
    const trimmed = draftName.trim();
    setEditingName(false);
    if (!onRename || !trimmed || trimmed === name) return;
    void onRename(trimmed);
  };

  const addToSystem = async () => {
    if (!systemAppSupported || busy || addingToSystemRef.current) return;
    addingToSystemRef.current = true;
    setAddingToSystem(true);
    try {
      await onAddToSystem();
    } finally {
      addingToSystemRef.current = false;
      setAddingToSystem(false);
    }
  };

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (editingName || isImeOwnedKeyboardEvent(event)) return;
    if (event.key === 'F2' && onRename && !actionsDisabled) {
      event.preventDefault();
      event.stopPropagation();
      startRename();
    }
  };

  const cardClasses = [
    'miniapp-installed-card',
    viewMode === 'list' && 'miniapp-installed-card--list',
    isPinnedCard && 'miniapp-installed-card--pinned',
    isRunning && 'is-running',
    menuOpen && 'is-menu-open',
    editingName && 'is-editing',
  ].filter(Boolean).join(' ');

  return (
    <article
      className={cardClasses}
      role="listitem"
      data-market-key={itemKey}
      data-openbitfun-component="miniapp-gallery-view"
      data-openbitfun-part="item"
      onKeyDown={handleCardKeyDown}
    >
      <div className="miniapp-installed-card__surface">
        <button
          type="button"
          className="miniapp-installed-card__primary"
          aria-label={t('card.start')}
          title={launchDisabledReason}
          disabled={launchDisabled || actionsDisabled || editingName}
          onClick={(event) => onLaunch(event.currentTarget)}
        >
          <span
            className="miniapp-installed-card__icon-tile"
            data-palette={palette}
            data-icon-kind={iconKind}
            aria-hidden="true"
          >
            {renderMiniAppIcon(app.icon || 'box', iconRenderSize)}
          </span>

          <span
            className="miniapp-installed-card__copy"
            data-openbitfun-component="miniapp-gallery-view"
            data-openbitfun-part="summary"
          >
            <span
              className="miniapp-installed-card__title-row"
              data-openbitfun-component="miniapp-gallery-view"
              data-openbitfun-part="title"
            >
              <span className="miniapp-installed-card__name">{name}</span>
              {isRunning ? (
                <span
                  className="miniapp-installed-card__running-dot"
                  aria-label={t('running')}
                  title={t('running')}
                />
              ) : null}
            </span>

            {description ? (
              <span className="miniapp-installed-card__description">
                {description}
              </span>
            ) : null}

            <span className="miniapp-installed-card__meta">
              <span className="miniapp-installed-card__meta-text">{metaLabel}</span>
              {nonRunningStatuses.map((status) => (
                <StatusPill key={`${status.tone}:${status.label}`} tone={status.tone}>
                  {status.label}
                </StatusPill>
              ))}
            </span>
          </span>
        </button>

        {editingName ? (
          <div className="miniapp-installed-card__rename-overlay">
            <input
              ref={renameInputRef}
              type="text"
              className="miniapp-installed-card__rename-input"
              value={draftName}
              maxLength={64}
              placeholder={t('card.renamePlaceholder')}
              aria-label={t('card.rename')}
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={commitRename}
              onKeyDown={(event) => {
                if (isImeOwnedKeyboardEvent(event)) return;
                if (event.key === 'Enter') {
                  event.preventDefault();
                  commitRename();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  cancelRename();
                }
              }}
            />
          </div>
        ) : null}

        <div
          className="miniapp-installed-card__float-actions"
          data-openbitfun-part="actions"
        >
          <button
            type="button"
            className={`miniapp-installed-card__icon-btn${pinned ? ' is-pinned' : ''}`}
            aria-label={t(pinned ? 'navigation.remove' : 'navigation.add')}
            aria-pressed={pinned}
            title={t(pinned ? 'navigation.remove' : 'navigation.add')}
            disabled={actionsDisabled}
            onClick={(event) => {
              event.stopPropagation();
              toggle();
            }}
          >
            <Pin size={13} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="miniapp-installed-card__icon-btn"
            aria-label={t('library.viewDetails', { name })}
            title={t('card.details')}
            disabled={actionsDisabled}
            onClick={(event) => {
              event.stopPropagation();
              onOpenDetails();
            }}
          >
            <Info size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="miniapp-installed-card__icon-btn"
            aria-label={t('presentation.moreActions')}
            title={t('presentation.moreActions')}
            disabled={actionsDisabled}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            onClick={(event) => {
              event.stopPropagation();
              moreTriggerRef.current = event.currentTarget;
              setMenuOpen((open) => !open);
            }}
          >
            <MoreHorizontal size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <MenuPopover
        id={menuId}
        anchorRef={moreTriggerRef}
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        aria-label={t('presentation.moreActions')}
        title={systemAppSupported ? undefined : t('presentation.unsupported')}
        aria-description={systemAppSupported ? undefined : t('presentation.unsupported')}
        items={[
          ...(onLaunchWindow && systemAppSupported ? [{
            id: 'open-window',
            label: t('presentation.openWindow'),
            icon: <Icon glyph={ExternalLink} size="sm" />,
            disabled: launchDisabled || actionsDisabled,
            onSelect: () => onLaunchWindow(moreTriggerRef.current ?? undefined),
          }] : []),
          {
            id: 'details',
            label: t('card.details'),
            icon: <Icon glyph={Info} size="sm" />,
            onSelect: onOpenDetails,
          },
          ...(onRename ? [{
            id: 'rename',
            label: t('card.rename'),
            icon: <Icon glyph={Pencil} size="sm" />,
            disabled: actionsDisabled,
            onSelect: startRename,
          }] : []),
          ...(onChangeIcon ? [{
            id: 'change-icon',
            label: t('card.changeIcon'),
            icon: <Icon glyph={ImageIcon} size="sm" />,
            disabled: actionsDisabled,
            onSelect: onChangeIcon,
          }] : []),
          ...(onRename && hasCustomName ? [{
            id: 'reset-name',
            label: t('card.resetName'),
            icon: <Icon glyph={RotateCcw} size="sm" />,
            disabled: actionsDisabled,
            onSelect: () => void onRename(null),
          }] : []),
          {
            id: 'navigation',
            label: t(pinned ? 'navigation.remove' : 'navigation.add'),
            icon: <Icon name="pin" size="sm" />,
            onSelect: toggle,
          },
          {
            id: 'install',
            label: t('presentation.install'),
            icon: <Icon glyph={MonitorDown} size="sm" />,
            disabled: !systemAppSupported || actionsDisabled,
            onSelect: () => void addToSystem(),
          },
          {
            id: 'delete',
            label: t('card.delete'),
            icon: <Icon name="delete" size="sm" />,
            disabled: actionsDisabled,
            tone: 'danger',
            onSelect: onDelete,
          },
        ]}
      />
    </article>
  );
}
