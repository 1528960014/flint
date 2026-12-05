import { ChevronDown, ChevronRight, Clock, Square } from 'lucide-react';
import React from 'react';
import type { MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useI18n } from '@/infrastructure/i18n';
import { renderMiniAppIcon } from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import {
  formatSparkRelativeTime,
  resolveSparkIconKind,
  resolveSparkIconPalette,
} from '../utils/sparkCardVisuals';
import './SparkRecentStrip.scss';

interface SparkRecentStripProps {
  apps: MiniAppMeta[];
  activeIdSet: Set<string>;
  lastOpenedMap: Record<string, number>;
  busyAppIds: string[];
  collapsed: boolean;
  onToggleCollapse: () => void;
  onLaunch: (appId: string, trigger?: HTMLElement) => void;
  onStop: (appId: string) => void | Promise<void>;
}

export const SparkRecentStrip: React.FC<SparkRecentStripProps> = ({
  apps,
  activeIdSet,
  lastOpenedMap,
  busyAppIds,
  collapsed,
  onToggleCollapse,
  onLaunch,
  onStop,
}) => {
  const { t, currentLanguage } = useI18n('scenes/spark');

  if (apps.length === 0) return null;

  return (
    <section className="spark-recent" aria-label={t('library.continueSection')}>
      <div className="spark-recent__head">
        <button
          type="button"
          className="spark-recent__toggle"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('library.continueExpand') : t('library.continueCollapse')}
          onClick={onToggleCollapse}
        >
          {collapsed
            ? <ChevronRight size={13} aria-hidden="true" />
            : <ChevronDown size={13} aria-hidden="true" />}
          <Clock size={13} strokeWidth={2} className="spark-recent__head-icon" aria-hidden="true" />
          <span>{t('library.continueSection')}</span>
          <span className="spark-recent__count">{apps.length}</span>
        </button>
      </div>

      {!collapsed ? (
        <div className="spark-recent__grid" role="list">
          {apps.map((app) => {
            const name = pickLocalizedString(app, currentLanguage, 'name');
            const isRunning = activeIdSet.has(app.id);
            const isBusy = busyAppIds.includes(app.id);
            const openedAt = lastOpenedMap[app.id];
            const palette = resolveSparkIconPalette(app);
            const iconKind = resolveSparkIconKind(app.icon);
            const subLabel = isRunning
              ? t('running')
              : openedAt
                ? formatSparkRelativeTime(openedAt, currentLanguage)
                : '';

            return (
              <div
                key={app.id}
                role="listitem"
                className={`spark-recent__item${isRunning ? ' is-running' : ''}`}
              >
                <button
                  type="button"
                  className="spark-recent__card"
                  disabled={isBusy}
                  onClick={(event) => onLaunch(app.id, event.currentTarget)}
                >
                  <span
                    className="spark-recent__tile"
                    data-palette={palette}
                    data-icon-kind={iconKind}
                    aria-hidden="true"
                  >
                    {renderMiniAppIcon(app.icon || 'box', iconKind === 'skeuo' ? 34 : 18)}
                  </span>
                  <span className="spark-recent__info">
                    <span className="spark-recent__name">{name}</span>
                    {subLabel ? (
                      <span className="spark-recent__sub">
                        {isRunning ? <span className="spark-recent__dot" aria-hidden="true" /> : null}
                        <span>{subLabel}</span>
                      </span>
                    ) : null}
                  </span>
                </button>

                {isRunning ? (
                  <button
                    type="button"
                    className="spark-recent__stop"
                    aria-label={`${t('card.stop')} ${name}`}
                    title={t('card.stop')}
                    onClick={(event) => {
                      event.stopPropagation();
                      void onStop(app.id);
                    }}
                  >
                    <Square size={10} fill="currentColor" aria-hidden="true" />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
    </section>
  );
};
