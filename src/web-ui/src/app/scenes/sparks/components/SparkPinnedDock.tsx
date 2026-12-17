import { Pin, X } from 'lucide-react';
import React, { useState } from 'react';
import type { SparkMeta } from '@/infrastructure/api/service-api/SparkAPI';
import { useI18n } from '@/infrastructure/i18n';
import { renderMiniAppIcon } from '../utils/miniAppIcons';
import { pickLocalizedString } from '../utils/pickLocalizedString';
import { resolveSparkIconKind, resolveSparkIconPalette } from '../utils/sparkCardVisuals';
import './SparkPinnedDock.scss';

interface SparkPinnedDockProps {
  apps: SparkMeta[];
  activeIdSet: Set<string>;
  busyAppIds: string[];
  onLaunch: (appId: string, trigger?: HTMLElement) => void;
  onUnpin: (appId: string) => void;
  onReorder: (fromAppId: string, toAppId: string) => void;
}

export const SparkPinnedDock: React.FC<SparkPinnedDockProps> = ({
  apps,
  activeIdSet,
  busyAppIds,
  onLaunch,
  onUnpin,
  onReorder,
}) => {
  const { t, currentLanguage } = useI18n('scenes/spark');
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  if (apps.length === 0) {
    return (
      <section
        className="spark-dock spark-dock--empty"
        aria-label={t('navigation.pinned')}
        data-testid="spark-pinned-section"
      >
        <div className="spark-dock__empty-bar">
          <Pin size={13} strokeWidth={1.9} aria-hidden="true" />
          <span>{t('library.pinnedEmptyHint')}</span>
        </div>
      </section>
    );
  }

  return (
    <section
      className="spark-dock"
      data-openbitfun-component="spark-surfaces"
      data-openbitfun-part="pinnedDock"
      aria-label={t('navigation.pinned')}
      data-testid="spark-pinned-section"
    >
      <div className="spark-dock__head" data-openbitfun-component="spark-surfaces" data-openbitfun-part="pinnedHead">
        <h2 className="spark-dock__title">
          <Pin size={13} strokeWidth={2} className="spark-dock__title-icon" aria-hidden="true" />
          <span>{t('navigation.pinned')}</span>
        </h2>
        <span className="spark-dock__hint">{t('library.pinnedHint')}</span>
      </div>

      <div className="spark-dock__tray" data-openbitfun-component="spark-surfaces" data-openbitfun-part="pinnedTray" role="list">
        {apps.map((app) => {
          const name = pickLocalizedString(app, currentLanguage, 'name');
          const isRunning = activeIdSet.has(app.id);
          const isBusy = busyAppIds.includes(app.id);
          const palette = resolveSparkIconPalette(app);
          const iconKind = resolveSparkIconKind(app.icon);
          const isDragging = draggingId === app.id;
          const isDragOver = dragOverId === app.id && draggingId !== app.id;

          return (
            <div
              key={app.id}
              role="listitem"
              draggable
              data-openbitfun-component="spark-surfaces"
              data-openbitfun-part="pinnedItem"
              className={[
                'spark-dock__item',
                isRunning && 'is-running',
                isDragging && 'is-dragging',
                isDragOver && 'is-drag-over',
              ].filter(Boolean).join(' ')}
              onDragStart={(event) => {
                setDraggingId(app.id);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', app.id);
              }}
              onDragOver={(event) => {
                if (!draggingId || draggingId === app.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setDragOverId(app.id);
              }}
              onDragLeave={() => {
                if (dragOverId === app.id) setDragOverId(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const fromId = draggingId || event.dataTransfer.getData('text/plain');
                if (fromId && fromId !== app.id) {
                  onReorder(fromId, app.id);
                }
                setDraggingId(null);
                setDragOverId(null);
              }}
              onDragEnd={() => {
                setDraggingId(null);
                setDragOverId(null);
              }}
            >
              <button
                type="button"
                className="spark-dock__launch"
                disabled={isBusy}
                aria-label={t(isRunning ? 'card.switchToAppTitle' : 'card.launchApp', { name })}
                onClick={(event) => onLaunch(app.id, event.currentTarget)}
              >
                <span
                  className="spark-dock__tile"
                  data-palette={palette}
                  data-icon-kind={iconKind}
                  aria-hidden="true"
                >
                  {renderMiniAppIcon(app.icon || 'box', iconKind === 'skeuo' ? 52 : 26)}
                </span>
                <span className="spark-dock__label">{name}</span>
              </button>

              <button
                type="button"
                className="spark-dock__unpin"
                aria-label={t('navigation.removeApp', { name })}
                title={t('navigation.remove')}
                onClick={(event) => {
                  event.stopPropagation();
                  onUnpin(app.id);
                }}
              >
                <X size={11} strokeWidth={2.2} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
};
