/**
 * ItemDetailHeader — sticky top header of the right-pane item detail.
 *
 * Ports Orca's `BotItemHeader`: `#N` tabular number, clamped title,
 * interactive status pill, owner-aware meta line, and the compact worker/PR
 * link chips. Header height is measured (never guessed) and published as
 * `scroll-padding-top` on the scroll host so anchor jumps never hide behind
 * the sticky chrome.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { OverflowText } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import type { FlintItem } from '@/core/orchestration/types';
import { isFlintItemOpen } from '@/core/orchestration/types';
import { notificationService } from '@/shared/notification-system';
import { ItemStatusPill } from './ItemStatusPill';
import { ItemOwnerBadge } from './ItemOwnerBadge';
import { ItemLinkChips } from './ItemLinkChips';

export interface ItemDetailHeaderProps {
  item: FlintItem;
  /** Scroll container; receives the measured `scroll-padding-top`. */
  scrollHost: HTMLDivElement | null;
}

export function ItemDetailHeader({ item, scrollHost }: ItemDetailHeaderProps) {
  const { t, formatDate, formatRelativeTime } = useI18n('components');
  const headerRef = useRef<HTMLElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const closeItem = useOrchestrationStore(state => state.closeItem);
  const updateItemStatus = useOrchestrationStore(state => state.updateItemStatus);
  const open = isFlintItemOpen(item.status);

  // Orca rule: header height is measured with a ResizeObserver and only then
  // becomes scroll padding; a fixed guess breaks under font scaling.
  useEffect(() => {
    if (!scrollHost) return;
    const header = headerRef.current;
    if (!header) return;
    const apply = () => {
      scrollHost.style.scrollPaddingTop = `${header.offsetHeight}px`;
    };
    apply();
    const observer = new ResizeObserver(apply);
    observer.observe(header);
    return () => {
      observer.disconnect();
      scrollHost.style.scrollPaddingTop = '';
    };
  }, [scrollHost]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [menuOpen]);

  const settle = useCallback((operation: Promise<void>) => {
    setMenuOpen(false);
    void operation.catch(() => notificationService.error(t('itemsPanel.statusMenu.failed')));
  }, [t]);

  const waitingSince = item.waitingAt
    ? formatRelativeTime(new Date(item.waitingAt))
    : null;

  return (
    <header
      ref={headerRef}
      className="flint-items-panel__detail-header"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="detailHeader"
      data-testid="item-detail-header"
    >
      <div className="flint-items-panel__detail-title-row">
        <span className="flint-items-panel__detail-number">#{item.number}</span>
        <OverflowText className="flint-items-panel__detail-title">{item.title}</OverflowText>
        <div className="flint-items-panel__status-control" ref={menuRef}>
          <ItemStatusPill
            status={item.status}
            menuOpen={menuOpen}
            onOpenMenu={() => setMenuOpen(value => !value)}
          />
          {menuOpen && (
            <div
              className="flint-items-panel__status-menu"
              role="menu"
              data-openbitfun-component="items-panel"
              data-openbitfun-part="statusMenu"
              data-testid="item-status-menu"
            >
              <span className="flint-items-panel__status-menu-label">
                {t('itemsPanel.statusMenu.label')}
              </span>
              {open ? (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => settle(closeItem(item.id, 'done'))}
                  >
                    {t('itemsPanel.statusMenu.done')}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => settle(closeItem(item.id, 'cancelled'))}
                  >
                    {t('itemsPanel.statusMenu.cancel')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => settle(updateItemStatus(item.id, 'in_progress'))}
                >
                  {t('itemsPanel.statusMenu.reopen')}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      <div
        className="flint-items-panel__detail-meta"
        data-openbitfun-component="items-panel"
        data-openbitfun-part="detailMeta"
      >
        <span className="flint-items-panel__detail-meta-text">
          {t('itemsPanel.metaLine', { number: item.number })}
          {' · '}
          {formatDate(new Date(item.updatedAt))}
        </span>
      </div>
      <div
        className="flint-items-panel__detail-owner"
        data-openbitfun-component="items-panel"
        data-openbitfun-part="detailOwner"
      >
        <span className="flint-items-panel__detail-owner-label">{t('itemsPanel.detail.ownerLabel')}</span>
        <ItemOwnerBadge item={item} />
        {waitingSince && (
          <span className="flint-items-panel__detail-waiting-since" data-openbitfun-component="items-panel" data-openbitfun-part="waitingSince">
            {t('itemsPanel.detail.waitingSince', { time: waitingSince })}
          </span>
        )}
      </div>
      {item.links.length > 0 && <ItemLinkChips item={item} />}
      {item.doneMeans && (
        <p className="flint-items-panel__detail-done-means" title={item.doneMeans} data-openbitfun-component="items-panel" data-openbitfun-part="doneMeans">
          <span className="flint-items-panel__detail-done-label">{t('itemsPanel.detail.doneMeans')}</span>{' '}
          {item.doneMeans}
        </p>
      )}
      {item.waitingNote && (
        <p className="flint-items-panel__detail-waiting-note">{item.waitingNote}</p>
      )}
      {!open && (
        <div className="flint-items-panel__detail-closed" data-openbitfun-component="items-panel" data-openbitfun-part="closeBanner" data-testid="item-closed-banner">
          <span>{t(item.status === 'cancelled' ? 'itemsPanel.detail.closedCancelled' : 'itemsPanel.detail.closedDone')}</span>
          {item.closeNote && <p>{item.closeNote}</p>}
        </div>
      )}
      {item.mailState === 'failed' && (
        <div className="flint-items-panel__detail-alert" data-openbitfun-component="items-panel" data-openbitfun-part="deliveryBanner" role="status">
          {t('itemsPanel.delivery.failed')}
        </div>
      )}
    </header>
  );
}
