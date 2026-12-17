import { ChevronDown, ChevronRight, Clock, Square } from 'lucide-react';
import React from 'react';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { useI18n } from '@/infrastructure/i18n';
import { renderMiniAppIcon } from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import {
  resolveSparkIconKind,
  resolveSparkIconPalette,
} from '../utils/sparkCardVisuals';
import './SparkRecentStrip.scss';

interface SparkRecentStripProps {
  apps: SparkMeta[];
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
  busyAppIds,
  collapsed,
  onToggleCollapse,
  onLaunch,
  onStop,
}) => {
  const { t, currentLanguage } = useI18n('scenes/spark');

  if (apps.length === 0) return null;

  return (
    <section className="spark-recent" data-openbitfun-component="spark-surfaces" data-openbitfun-part="recentStrip" aria-label={t('library.continueSection')}>
      <div className="spark-recent__head" data-openbitfun-component="spark-surfaces" data-openbitfun-part="recentHead">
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
        <div className="spark-recent__grid" data-openbitfun-component="spark-surfaces" data-openbitfun-part="recentGrid" role="list">
          {apps.map((app) => {
            const name = pickLocalizedString(app, currentLanguage, 'name');
            const isRunning = activeIdSet.has(app.id);
            const isBusy = busyAppIds.includes(app.id);
            const palette = resolveSparkIconPalette(app);
            const iconKind = resolveSparkIconKind(app.icon);

            return (
              <div
                key={app.id}
                role="listitem"
                data-openbitfun-component="spark-surfaces"
                data-openbitfun-part="recentItem"
                className={`spark-recent__item${isRunning ? ' is-running' : ''}`}
              >
                <button
                  type="button"
                  className="spark-recent__card"
                  title={name}
                  disabled={isBusy}
                  onClick={(event) => onLaunch(app.id, event.currentTarget)}
                >
                  <span
                    className="spark-recent__tile"
                    data-palette={palette}
                    data-icon-kind={iconKind}
                    aria-hidden="true"
                  >
                    {renderMiniAppIcon(app.icon || 'box', iconKind === 'skeuo' ? 32 : 18)}
                  </span>
                  <span className="spark-recent__info">
                    <span className="spark-recent__name">{name}</span>
                    {isRunning ? (
                      <span
                        className="spark-recent__dot"
                        aria-label={t('running')}
                        title={t('running')}
                      />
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
