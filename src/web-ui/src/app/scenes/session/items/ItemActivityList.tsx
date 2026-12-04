/**
 * ItemActivityList — vertical timeline of one item's events.
 *
 * Ports Orca's `BotItemActivityList`: a 1px rail with one visual unit per
 * event kind — comments as clean cards with image thumbnails (click to
 * lightbox), everything else (status changes, worker updates, links, asks)
 * as one-line muted entries with a crisp glyph. Optimistic pending comments
 * append last with pending/failed+retry state. Clicking a comment quotes it
 * into the composer. "Load earlier" resumes the paged read when a cursor
 * exists.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  CircleCheck,
  CircleX,
  Link as LinkIcon,
  MessageSquareQuote,
  Play,
  RotateCw,
  UserCheck,
  X,
} from 'lucide-react';
import { createOverlayPortal, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { workspaceAPI } from '@/infrastructure/api/service-api/WorkspaceAPI';
import {
  discardPendingComment,
  retryPendingComment,
  useItemPendingComments,
} from '@/core/orchestration/flint-item-pending-comments';
import {
  flintItemEventActor,
  flintItemEventImages,
  type FlintItemCommentImage,
  type FlintItemEvent,
  type FlintItemEventKind,
} from '@/core/orchestration/types';
import { ItemRichText } from './ItemRichText';
import './ItemsPanel.scss';

const KIND_GLYPH: Record<FlintItemEventKind, React.ComponentType<{ size?: number | string }> | null> = {
  created: Play,
  comment: MessageSquareQuote,
  status_changed: CircleCheck,
  asked: UserCheck,
  answered: CircleCheck,
  linked: LinkIcon,
  worker_update: Play,
  made: Play,
  commented: MessageSquareQuote,
  status: CircleCheck,
};

const FAILURE_KIND: Partial<Record<FlintItemEventKind, React.ComponentType<{ size?: number | string }>>> = {
  status_changed: CircleX,
  status: CircleX,
  worker_update: CircleX,
};

export interface ItemActivityListProps {
  itemId: string;
  events: FlintItemEvent[];
  /** Older events still exist behind this opaque cursor. */
  earlierCursor?: string;
  loadingEarlier: boolean;
  onLoadEarlier: () => void;
  /** Quote a committed comment into the composer. */
  onQuote: (body: string) => void;
}

const KNOWN_STATUS_KEYS = new Set(['planned', 'in_progress', 'needs_you', 'waiting', 'done', 'cancelled']);
const KNOWN_LINK_KIND_KEYS = new Set(['worker', 'pr', 'url', 'session', 'worktree', 'dispatch', 'file', 'automation']);

function formatMetaLine(kindLabel: string, author: string, detail: string): string {
  const body = detail.trim();
  return body ? `${kindLabel} · ${author} · ${body}` : `${kindLabel} · ${author}`;
}

function formatSemanticDetail(
  event: FlintItemEvent,
  t: (key: string) => string,
): string {
  if (event.kind === 'status' || event.kind === 'status_changed') {
    const metaStatus = typeof event.metadata?.status === 'string' ? event.metadata.status : null;
    if (metaStatus && KNOWN_STATUS_KEYS.has(metaStatus)) {
      return t(`itemsPanel.status.${metaStatus}`);
    }
    const raw = (event.action || event.body || '').trim();
    const arrowMatch = raw.match(/^([a-z_]+)\s*(?:->|→)\s*([a-z_]+)(.*)$/i);
    if (arrowMatch) {
      const fromKey = arrowMatch[1].toLowerCase();
      const toKey = arrowMatch[2].toLowerCase();
      const tail = arrowMatch[3]?.trim();
      const fromLabel = KNOWN_STATUS_KEYS.has(fromKey) ? t(`itemsPanel.status.${fromKey}`) : arrowMatch[1];
      const toLabel = KNOWN_STATUS_KEYS.has(toKey) ? t(`itemsPanel.status.${toKey}`) : arrowMatch[2];
      return tail ? `${fromLabel} → ${toLabel} ${tail}` : `${fromLabel} → ${toLabel}`;
    }
    if (KNOWN_STATUS_KEYS.has(raw.toLowerCase())) {
      return t(`itemsPanel.status.${raw.toLowerCase()}`);
    }
    return raw;
  }
  if (event.kind === 'linked') {
    const raw = (event.body || '').trim();
    const linkMatch = raw.match(/^([a-z_]+):(.+)$/i);
    if (linkMatch && KNOWN_LINK_KIND_KEYS.has(linkMatch[1].toLowerCase())) {
      return `${t(`itemsPanel.linkKind.${linkMatch[1].toLowerCase()}`)} ${linkMatch[2].trim()}`;
    }
    return raw;
  }
  const detail = (event.action || event.body || '').trim();
  if (/^asked a question$/i.test(detail)) {
    return '';
  }
  return detail;
}

function CommentAttachment({ image, onPreview }: { image: FlintItemCommentImage; onPreview: (source: string) => void }) {
  const { path, mime, dataUrl, name } = image;
  const [loaded, setLoaded] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!path || dataUrl) return;
    let disposed = false;
    // Stored paths belong to the execution host; WorkspaceAPI routes the read there.
    void workspaceAPI.readFileContent(path, 'base64').then(content => {
      if (!disposed) setLoaded(`data:${mime};base64,${content}`);
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => { disposed = true; };
  }, [path, dataUrl, mime]);

  const source = dataUrl ?? loaded;
  if (!source || failed) {
    return (
      <span className="flint-items-panel__comment-file-chip" role={failed ? 'alert' : undefined}>
        {name}
      </span>
    );
  }
  if (mime === 'text/plain') {
    return (
      <a className="flint-items-panel__comment-file-chip" href={source} download={name}>
        {name}
      </a>
    );
  }
  return (
    <button
      type="button"
      className="flint-items-panel__comment-image"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="commentImage"
      aria-label={name}
      title={name}
      onClick={() => onPreview(source)}
    >
      <img src={source} alt={name} loading="lazy" onError={() => setFailed(true)} />
    </button>
  );
}

function ImageThumbnails({ images }: { images: FlintItemCommentImage[] }) {
  const { t } = useI18n('components');
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    if (!lightbox) return;
    const onKeyDown = (keyboardEvent: KeyboardEvent) => {
      if (keyboardEvent.key === 'Escape') {
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        setLightbox(null);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [lightbox]);

  if (images.length === 0) return null;

  const overlayHost = typeof document !== 'undefined' ? getAppearanceOverlayHost() : null;

  return (
    <div className="flint-items-panel__comment-images" data-testid="item-comment-images">
      {images.map((image, index) => (
        <CommentAttachment key={image.path ?? `${image.name}:${index}`} image={image} onPreview={setLightbox} />
      ))}
      {lightbox && overlayHost && createOverlayPortal(
        <div
          className="flint-items-panel__lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={t('itemsPanel.imagePreview')}
          data-testid="item-comment-lightbox"
          onClick={() => setLightbox(null)}
        >
          <img
            src={lightbox}
            alt={t('itemsPanel.imagePreview')}
            onClick={event => event.stopPropagation()}
          />
          <button
            type="button"
            className="flint-items-panel__lightbox-close"
            aria-label={t('itemsPanel.closePreview')}
            onClick={() => setLightbox(null)}
          >
            <X size={14} />
          </button>
        </div>,
        overlayHost,
      )}
    </div>
  );
}

export function ItemActivityList({
  itemId,
  events,
  earlierCursor,
  loadingEarlier,
  onLoadEarlier,
  onQuote,
}: ItemActivityListProps) {
  const { t, formatDate } = useI18n('components');
  const pending = useItemPendingComments(itemId);
  const sorted = useMemo(() => [...events].sort((left, right) => left.seq - right.seq), [events]);

  const formatTimestamp = (iso: string): string | null => {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) return null;
    return formatDate(new Date(parsed), { hour: '2-digit', minute: '2-digit' });
  };

  const actorLabel = (event: FlintItemEvent): string => {
    const actor = flintItemEventActor(event);
    return actor.name?.trim() || t(`itemsPanel.actor.${actor.kind ?? 'system'}`);
  };

  return (
    <section
      className="flint-items-panel__activity"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="activity"
      data-testid="item-activity-list"
    >
      {earlierCursor !== undefined && (
        <button
          type="button"
          className="flint-items-panel__activity-earlier"
          disabled={loadingEarlier}
          data-testid="item-load-earlier"
          onClick={onLoadEarlier}
        >
          {loadingEarlier ? t('itemsPanel.loadingEarlier') : t('itemsPanel.loadEarlier')}
        </button>
      )}
      <ol className="flint-items-panel__activity-rail">
        {sorted.map(event => {
          const actor = flintItemEventActor(event);
          const author = actorLabel(event);
          if (event.kind === 'comment' || event.kind === 'commented') {
            const images = flintItemEventImages(event);
            const timestamp = formatTimestamp(event.createdAt);
            return (
              <li
                key={event.id}
                className={`flint-items-panel__activity-row is-comment is-author-${actor.kind ?? 'system'}`}
                data-openbitfun-component="items-panel"
                data-openbitfun-part="activityRow"
                data-openbitfun-state={event.kind}
                data-openbitfun-actor-kind={actor.kind ?? 'system'}
                data-testid="item-activity-row"
              >
                <div
                  className="flint-items-panel__comment-card"
                  data-openbitfun-component="items-panel"
                  data-openbitfun-part="commentCard"
                  data-openbitfun-mail={event.mail ?? undefined}
                >
                  <div
                    className="flint-items-panel__comment-quote"
                    role="button"
                    tabIndex={0}
                    data-testid="item-comment-card"
                    title={t('itemsPanel.quoteHint')}
                    onClick={() => onQuote(event.body)}
                    onKeyDown={keyEvent => {
                      if (keyEvent.key !== 'Enter' && keyEvent.key !== ' ') return;
                      keyEvent.preventDefault();
                      onQuote(event.body);
                    }}
                  >
                    <span className="flint-items-panel__comment-card-head">
                      <span className="flint-items-panel__comment-author">{author}</span>
                      {timestamp && <span className="flint-items-panel__comment-time">{timestamp}</span>}
                      {event.mail === 'failed' && (
                        <span
                          className="flint-items-panel__comment-mail-failed"
                          data-openbitfun-component="items-panel"
                          data-openbitfun-part="mailFailed"
                          title={t('itemsPanel.delivery.failed')}
                        >
                          {t('itemsPanel.delivery.failedShort')}
                        </span>
                      )}
                    </span>
                    {event.body.trim().length > 0 && (
                      <ItemRichText text={event.body} />
                    )}
                  </div>
                  <ImageThumbnails images={images} />
                </div>
              </li>
            );
          }
          const Glyph = KIND_GLYPH[event.kind] ?? Play;
          const FailureGlyph = FAILURE_KIND[event.kind];
          const showFailure = Boolean(FailureGlyph) && /fail|cancel|stop|error|lost/i.test(event.body);
          const RowGlyph = showFailure && FailureGlyph ? FailureGlyph : Glyph;
          const kindClass = `is-kind-${event.kind.replace(/_/g, '-')}`;
          return (
            <li
              key={event.id}
              className={`flint-items-panel__activity-row is-line ${kindClass}${showFailure ? ' is-failure' : ''}`}
              data-openbitfun-component="items-panel"
              data-openbitfun-part="activityRow"
              data-openbitfun-state={event.kind}
              data-openbitfun-actor-kind={actor.kind ?? 'system'}
              data-testid="item-activity-row"
            >
              <span className="flint-items-panel__activity-glyph" aria-hidden="true">
                {React.createElement(RowGlyph, { size: 11 })}
              </span>
              <span className="flint-items-panel__activity-line">
                {formatMetaLine(
                  t(`itemsPanel.eventKind.${event.kind}`),
                  author,
                  formatSemanticDetail(event, t),
                )}
              </span>
            </li>
          );
        })}
        {pending.map(entry => (
          <li
            key={entry.key}
            className={`flint-items-panel__activity-row is-comment is-pending${entry.failed ? ' is-failed' : ''}`}
            data-openbitfun-component="items-panel"
            data-openbitfun-part="activityRow"
            data-openbitfun-part-pending="pendingRow"
            data-openbitfun-state={entry.failed ? 'failed' : 'pending'}
            data-testid="item-activity-pending"
          >
            <div className="flint-items-panel__comment-card is-optimistic">
              <span className="flint-items-panel__comment-card-head">
                <span className="flint-items-panel__comment-author">{t('itemsPanel.pendingLabel')}</span>
                {entry.failed && (
                  <span className="flint-items-panel__pending-actions">
                    {entry.mayHaveArrived && (
                      <span className="flint-items-panel__pending-ambiguous">{t('itemsPanel.mayHaveArrived')}</span>
                    )}
                    <Tooltip content={t('itemsPanel.retryComment')}>
                      <button
                        type="button"
                        className="flint-items-panel__pending-action"
                        aria-label={t('itemsPanel.retryComment')}
                        data-testid="item-pending-retry"
                        onClick={() => retryPendingComment(itemId, entry.key)}
                      >
                        <RotateCw size={11} />
                      </button>
                    </Tooltip>
                    <Tooltip content={t('itemsPanel.discardComment')}>
                      <button
                        type="button"
                        className="flint-items-panel__pending-action"
                        aria-label={t('itemsPanel.discardComment')}
                        data-testid="item-pending-discard"
                        onClick={() => discardPendingComment(itemId, entry.key)}
                      >
                        <X size={11} />
                      </button>
                    </Tooltip>
                  </span>
                )}
              </span>
              {entry.body.trim().length > 0 && (
                <p className="flint-items-panel__comment-body">{entry.body}</p>
              )}
              <ImageThumbnails images={entry.images} />
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
