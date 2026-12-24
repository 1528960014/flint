/**
 * ItemDetailPane — the Orca-grade item detail surface shared by the inspector
 * and the cross-project inbox.
 *
 * Sticky header, description, decision card, timeline, and an independent
 * bottom composer. Paints from the list cache immediately and refreshes full
 * events in the background, so switching items never flashes blank.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowDown, ArrowUp } from 'lucide-react';
import { hasOverlayLayers, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
import { setPendingCommentHooks } from '@/core/orchestration/flint-item-pending-comments';
import {
  flintItemActivityCursor,
  flintItemNeedsYou,
  isFlintItemOpen,
  type FlintItem,
  type FlintItemCommentImage,
} from '@/core/orchestration/types';
import { ItemDetailHeader } from './ItemDetailHeader';
import { ItemActivityList } from './ItemActivityList';
import { ItemReplyComposer } from './ItemReplyComposer';
import { ItemDecisionCard } from './ItemDecisionCard';
import { ItemRichText } from './ItemRichText';
import './ItemsPanel.scss';

export interface ItemDetailPaneProps {
  item: FlintItem;
  positionLabel?: string;
  /** Neighbors in the filtered list, for the stepper. */
  onStep: (delta: 1 | -1) => void;
  canStep: (delta: 1 | -1) => boolean;
  onBack: () => void;
  offline: boolean;
}

export function ItemDetailPane({ item, positionLabel, onStep, canStep, onBack, offline }: ItemDetailPaneProps) {
  const { t } = useI18n('components');
  const events = useOrchestrationStore(state => state.eventsByItem[item.id]);
  const hasEarlier = useOrchestrationStore(state => state.hasEarlierEventsByItem[item.id]);
  const loadItemEvents = useOrchestrationStore(state => state.loadItemEvents);
  const loadEarlierItemEvents = useOrchestrationStore(state => state.loadEarlierItemEvents);
  const commentItem = useOrchestrationStore(state => state.commentItem);
  const markSeen = useOrchestrationStore(state => state.markSeen);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [quoted, setQuoted] = useState<string | null>(null);
  const [scrollHost, setScrollHost] = useState<HTMLDivElement | null>(null);
  const returnTextRef = useRef<((body: string, images: FlintItemCommentImage[]) => void) | null>(null);
  const open = isFlintItemOpen(item.status);

  useEffect(() => {
    setQuoted(null);
    void loadItemEvents(item.id);
  }, [item.id, loadItemEvents]);

  // Opening the detail is what counts as reading the item: advance the local
  // cursor to the owner's current activity baseline. Own comments never move
  // that baseline, so this cannot mark someone else's later reply as read.
  useEffect(() => {
    const baseline = flintItemActivityCursor({
      othersLastEventId: item.othersLastEventId,
      lastEventId: item.lastEventId,
    });
    if (baseline) markSeen(item.id, baseline);
  }, [item.id, item.othersLastEventId, item.lastEventId, markSeen]);

  useEffect(() => setPendingCommentHooks(item.id, {
    returnText: (body, images) => returnTextRef.current?.(body, images),
  }), [item.id]);

  const registerReturnText = useCallback((hook: typeof returnTextRef.current) => {
    returnTextRef.current = hook;
  }, []);

  const handleSend = useCallback((body: string, images: FlintItemCommentImage[]) => {
    void commentItem(item.id, body, 'owner', { images });
  }, [commentItem, item.id]);

  const handleLoadEarlier = useCallback(() => {
    setLoadingEarlier(true);
    void loadEarlierItemEvents(item.id).finally(() => setLoadingEarlier(false));
  }, [loadEarlierItemEvents, item.id]);

  // Esc returns to the list (unless an overlay/popover/lightbox handled it);
  // Alt+Up/Down (and Alt+Cmd/Ctrl+Up/Down) steps between items.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (hasOverlayLayers()) return;
      if (event.key === 'Escape') {
        if (document.querySelector('[data-testid="item-link-chip-popover"], [data-testid="item-comment-lightbox"]')) {
          return;
        }
        event.preventDefault();
        onBack();
        return;
      }
      if (event.altKey && !event.shiftKey) {
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          onStep(-1);
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          onStep(1);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onBack, onStep]);

  return (
    <div
      className="flint-items-panel__detail-root"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="detailRoot"
      data-testid="inspector-item-detail"
    >
      <div className="flint-items-panel__back-row" data-openbitfun-component="items-panel" data-openbitfun-part="backRow" data-testid="item-detail-back-row">
        <Tooltip content={t('itemsPanel.backToList')}>
          <button
            type="button"
            className="flint-items-panel__back-btn"
            aria-label={t('itemsPanel.backToList')}
            data-testid="item-detail-back"
            onClick={onBack}
          >
            <ArrowLeft size={13} />
          </button>
        </Tooltip>
        {positionLabel && (
          <span className="flint-items-panel__back-position" data-testid="item-detail-position">
            {positionLabel}
          </span>
        )}
        <div className="flint-items-panel__stepper" data-openbitfun-component="items-panel" data-openbitfun-part="stepper">
          <Tooltip content={t('itemsPanel.prevItem')}>
            <button
              type="button"
              className="flint-items-panel__stepper-btn"
              aria-label={t('itemsPanel.prevItem')}
              data-testid="item-detail-prev"
              disabled={!canStep(-1)}
              onClick={() => onStep(-1)}
            >
              <ArrowUp size={13} />
            </button>
          </Tooltip>
          <Tooltip content={t('itemsPanel.nextItem')}>
            <button
              type="button"
              className="flint-items-panel__stepper-btn"
              aria-label={t('itemsPanel.nextItem')}
              data-testid="item-detail-next"
              disabled={!canStep(1)}
              onClick={() => onStep(1)}
            >
              <ArrowDown size={13} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div
        ref={setScrollHost}
        className="flint-items-panel__detail-body"
        data-openbitfun-component="items-panel"
        data-openbitfun-part="detailBody"
      >
        <ItemDetailHeader item={item} scrollHost={scrollHost} />
        {item.description && (
          <section
            className="flint-items-panel__detail-description"
            data-openbitfun-component="items-panel"
            data-openbitfun-part="detailDescription"
            data-testid="item-detail-description"
          >
            <ItemRichText text={item.description} />
          </section>
        )}
        {flintItemNeedsYou(item) && (
          <div className="flint-items-panel__decision-wrap">
            <ItemDecisionCard item={item} />
          </div>
        )}
        <ItemActivityList
          itemId={item.id}
          events={events ?? []}
          earlierCursor={hasEarlier}
          loadingEarlier={loadingEarlier}
          onLoadEarlier={handleLoadEarlier}
          onQuote={body => setQuoted(body)}
        />
      </div>

      <ItemReplyComposer
        itemId={item.id}
        offline={offline}
        disabled={!open}
        placeholder={t(open ? 'itemsPanel.composer.ownerPlaceholder' : 'itemsPanel.composer.closed')}
        quotedBody={quoted}
        onClearQuote={() => setQuoted(null)}
        onSend={(body, images) => {
          setQuoted(null);
          handleSend(body, images);
        }}
        registerReturnText={registerReturnText}
      />
    </div>
  );
}
