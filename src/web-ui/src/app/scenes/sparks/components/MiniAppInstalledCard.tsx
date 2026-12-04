import { Icon, MenuPopover, OverflowText, StatusPill, type StatusPillTone } from '@openbitfun/ui';
import { ExternalLink, MonitorDown, MoreHorizontal, Pin, Play } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useI18n } from '@/infrastructure/i18n';
import { normalizeSparkCategory, renderMiniAppIcon } from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import { useSparkLibraryPin } from '../useSparkLibraryPin';
import './MiniAppInstalledCard.scss';

export interface MiniAppLibraryStatus {
  label: string;
  tone: StatusPillTone;
}

type CardIconPalette = 'rose' | 'sky' | 'indigo' | 'emerald' | 'amber' | 'violet' | 'slate';

const CATEGORY_PALETTE_MAP: Record<string, CardIconPalette> = {
  productivity: 'rose',
  utilities: 'sky',
  developer: 'indigo',
  data: 'emerald',
  creative: 'violet',
  education: 'amber',
  entertainment: 'slate',
};

const FALLBACK_PALETTES: CardIconPalette[] = ['indigo', 'sky', 'emerald', 'amber', 'violet', 'rose'];

function resolveCardPalette(app: MiniAppMeta): CardIconPalette {
  const normalized = normalizeSparkCategory(app.category);
  const mapped = CATEGORY_PALETTE_MAP[normalized];
  if (mapped) return mapped;
  let hash = 0;
  for (let index = 0; index < app.id.length; index += 1) {
    hash = ((hash << 5) - hash + app.id.charCodeAt(index)) | 0;
  }
  return FALLBACK_PALETTES[Math.abs(hash) % FALLBACK_PALETTES.length];
}

interface MiniAppInstalledCardProps {
  app: MiniAppMeta;
  itemKey: string;
  statuses: MiniAppLibraryStatus[];
  categoryLabel?: string;
  isPinnedCard?: boolean;
  isRunning?: boolean;
  onOpenDetails: () => void;
  onLaunch: (trigger?: HTMLElement) => void;
  onLaunchWindow?: (trigger?: HTMLElement) => void;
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
  categoryLabel,
  isPinnedCard,
  isRunning,
  onOpenDetails,
  onLaunch,
  onLaunchWindow,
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
  const [menuOpen, setMenuOpen] = useState(false);
  const [addingToSystem, setAddingToSystem] = useState(false);
  const addingToSystemRef = useRef(false);
  const actionsDisabled = Boolean(busy || addingToSystem);
  const name = pickLocalizedString(app, currentLanguage, 'name');
  const description = pickLocalizedString(app, currentLanguage, 'description');
  const activityStatuses = statuses.filter(
    status => status.tone === 'info' || status.tone === 'accent' || status.tone === 'warning',
  );
  const nonRunningStatuses = activityStatuses.filter(status => !(isRunning && status.tone === 'info'));
  const palette = resolveCardPalette(app);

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

  return (
    <article
      className={`miniapp-installed-card${isPinnedCard ? ' miniapp-installed-card--pinned' : ''}${menuOpen ? ' is-menu-open' : ''}`}
      role="listitem"
      data-market-key={itemKey}
      data-openbitfun-component="miniapp-gallery-view"
      data-openbitfun-part="item"
    >
      <div className="miniapp-installed-card__surface">
        <button
          type="button"
          className="miniapp-installed-card__content"
          aria-label={t('library.viewDetails', { name })}
          onClick={onOpenDetails}
        >
          <span
            className="miniapp-installed-card__icon-tile"
            data-palette={palette}
            aria-hidden="true"
          >
            {renderMiniAppIcon(app.icon || 'box', 22)}
          </span>
          <span
            className="miniapp-installed-card__copy"
            data-openbitfun-component="miniapp-gallery-view"
            data-openbitfun-part="summary"
          >
            <span
              className="miniapp-installed-card__title"
              data-openbitfun-component="miniapp-gallery-view"
              data-openbitfun-part="title"
            >
              <OverflowText behavior="marquee">{name}</OverflowText>
              {isRunning ? (
                <span className="miniapp-installed-card__running-pill">
                  <span className="miniapp-installed-card__running-dot" aria-hidden="true" />
                  <span>{t('running')}</span>
                </span>
              ) : null}
              {nonRunningStatuses.map(status => (
                <StatusPill key={`${status.tone}:${status.label}`} tone={status.tone}>
                  {status.label}
                </StatusPill>
              ))}
            </span>
            <OverflowText className="miniapp-installed-card__description" lines={2}>
              {description}
            </OverflowText>
          </span>
        </button>

        <div className="miniapp-installed-card__footer">
          {categoryLabel ? (
            <span className="miniapp-installed-card__cat-tag">{categoryLabel}</span>
          ) : (
            <span />
          )}

          <div className="miniapp-installed-card__actions" data-openbitfun-part="actions">
            <button
              type="button"
              className="miniapp-installed-card__chip miniapp-installed-card__chip--launch"
              aria-label={t('card.start')}
              title={launchDisabledReason ?? t('card.start')}
              disabled={launchDisabled || actionsDisabled}
              onClick={event => onLaunch(event.currentTarget)}
            >
              <Play size={11} className="miniapp-installed-card__launch-icon" fill="currentColor" aria-hidden="true" />
              <span>{isRunning ? t('library.switchToApp') : t('card.start')}</span>
            </button>

            <button
              type="button"
              className={`miniapp-installed-card__chip miniapp-installed-card__chip--icon${pinned ? ' is-pinned' : ''}`}
              aria-label={t(pinned ? 'navigation.remove' : 'navigation.add')}
              aria-pressed={pinned}
              title={t(pinned ? 'navigation.remove' : 'navigation.add')}
              disabled={actionsDisabled}
              onClick={toggle}
            >
              <Pin size={13} fill={pinned ? 'currentColor' : 'none'} aria-hidden="true" />
            </button>

            <button
              type="button"
              className="miniapp-installed-card__chip miniapp-installed-card__chip--icon"
              aria-label={t('presentation.moreActions')}
              title={t('presentation.moreActions')}
              disabled={actionsDisabled}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              onClick={(event) => {
                moreTriggerRef.current = event.currentTarget;
                setMenuOpen((open) => !open);
              }}
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>
          </div>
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
