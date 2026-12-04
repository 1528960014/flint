/**
 * ItemReplyComposer — independent bottom composer of the item detail pane.
 *
 * Ports Orca's `BotItemCommentBox` pragmatics onto Flint primitives: clipboard
 * image paste + file attach through the existing chat image helpers, a
 * removable `[Image #N]` thumbnail strip, Enter sends / Shift+Enter newline
 * (Cmd/Ctrl+Enter kept as an alias), IME composition guard, auto-growing
 * textarea, long-paste safety, and a disabled state while offline.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import type { FlintItemCommentImage } from '@/core/orchestration/types';
import { readFileAsDataUrl, validateImageFile } from '@/flow_chat/utils/imageUtils';

/** Orca parity: a paste longer than the item text budget becomes a file chip. */
const LONG_PASTE_THRESHOLD = 8_000;
/** Client-side cap so peer-device proxies never carry unbounded base64. */
const MAX_IMAGES = 8;
const DRAFT_PREFIX = 'flint.items.draft.v1.';

function draftKey(itemId: string): string {
  return `${DRAFT_PREFIX}${itemId}`;
}

function readDraft(itemId: string): string {
  if (typeof window === 'undefined') return '';
  try {
    return window.localStorage.getItem(draftKey(itemId)) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(itemId: string, body: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (body) window.localStorage.setItem(draftKey(itemId), body);
    else window.localStorage.removeItem(draftKey(itemId));
  } catch {
    // A full quota must not break typing; the in-memory draft still works.
  }
}

async function readAttachment(file: File, mime = file.type): Promise<FlintItemCommentImage> {
  const data = await readFileAsDataUrl(file);
  const dataUrl = mime === file.type ? data : `data:${mime}${data.slice(data.indexOf(';base64,'))}`;
  return { name: file.name, bytes: file.size, mime, dataUrl };
}

export interface ItemReplyComposerProps {
  itemId: string;
  offline: boolean;
  /** Closed items keep their history but accept no new comments. */
  disabled?: boolean;
  /** Surface-specific placeholder; defaults to the inspector reply copy. */
  placeholder?: string;
  quotedBody?: string | null;
  onClearQuote: () => void;
  onSend: (body: string, images: FlintItemCommentImage[]) => void;
  /** Register a returnText hook target so refused optimistic text comes home. */
  registerReturnText: (returnText: ((body: string, images: FlintItemCommentImage[]) => void) | null) => void;
}

export function ItemReplyComposer({
  itemId,
  offline,
  disabled = false,
  placeholder,
  quotedBody,
  onClearQuote,
  onSend,
  registerReturnText,
}: ItemReplyComposerProps) {
  const { t } = useI18n('components');
  const [draft, setDraft] = useState(() => readDraft(itemId));
  const [draftItemId, setDraftItemId] = useState(itemId);
  const [images, setImages] = useState<FlintItemCommentImage[]>([]);
  const [composing, setComposing] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const inactive = offline || disabled;

  // Each item owns its draft: switching items must not carry text across.
  // Adjust during render so the persistence effect never writes item A's text
  // into item B before the load effect settles.
  if (draftItemId !== itemId) {
    setDraftItemId(itemId);
    setDraft(readDraft(itemId));
    setImages([]);
  }

  useEffect(() => {
    if (draftItemId === itemId) writeDraft(itemId, draft);
  }, [draft, draftItemId, itemId]);

  // Auto-grow, capped so a long draft scrolls inside the composer.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = '0px';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 160)}px`;
  }, [draft]);

  // Failed optimistic comments return their text (and images) here.
  useEffect(() => {
    registerReturnText((body, returnedImages) => {
      setDraft(current => (current ? `${current}\n${body}` : body));
      if (returnedImages.length > 0) {
        setImages(current => [...current, ...returnedImages].slice(0, MAX_IMAGES));
      }
      textareaRef.current?.focus();
    });
    return () => registerReturnText(null);
  }, [registerReturnText]);

  const addImages = useCallback((files: File[]) => {
    void Promise.all(files.slice(0, MAX_IMAGES).filter(file => validateImageFile(file).valid)
      .map(file => readAttachment(file, file.type === 'image/jpg' ? 'image/jpeg' : file.type).catch(() => null)))
      .then(attachments => {
        setImages(current => [...current, ...attachments.filter(attachment => attachment !== null)].slice(0, MAX_IMAGES));
        textareaRef.current?.focus();
      });
  }, []);

  const handlePaste = useCallback((event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'));
    if (files.length > 0) {
      event.preventDefault();
      addImages(files);
      return;
    }
    // Long-paste safety: a huge pasted text becomes a file chip, Orca-style.
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (text.length > LONG_PASTE_THRESHOLD && images.length < MAX_IMAGES) {
      const file = new File([text], `pasted-${Date.now()}.txt`, { type: 'text/plain' });
      if (file.size > 20 * 1024 * 1024) return;
      event.preventDefault();
      void readAttachment(file).then(attachment => {
        const marker = `[${t('itemsPanel.pastedText')}]`;
        setDraft(current => (current ? `${current}\n${marker}` : marker));
        setImages(current => [...current, attachment]);
      }).catch(() => setDraft(current => `${current}${text}`));
    }
  }, [addImages, images.length, t]);

  const handleFiles = useCallback((files: FileList | null) => {
    const imageFiles = Array.from(files ?? []).filter(file => file.type.startsWith('image/'));
    if (imageFiles.length === 0) return;
    addImages(imageFiles);
  }, [addImages]);

  const send = useCallback(() => {
    if (inactive) return;
    const trimmed = draft.trim();
    if (!trimmed && images.length === 0) return;
    const cleanQuote = quotedBody?.trim();
    const quotedPrefix = cleanQuote
      ? cleanQuote.split('\n').map(line => `> ${line}`).join('\n')
      : '';
    const body = quotedPrefix
      ? (trimmed ? `${quotedPrefix}\n\n${trimmed}` : quotedPrefix)
      : trimmed;
    onSend(body, images);
    setDraft('');
    setImages([]);
    writeDraft(itemId, '');
  }, [draft, images, inactive, itemId, onSend, quotedBody]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return;
    const native = event.nativeEvent as KeyboardEvent & { isComposing?: boolean };
    if (native.isComposing || composing) return;
    if (event.shiftKey) return;
    if (!(event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      send();
      return;
    }
    // Cmd/Ctrl+Enter stays an alias for send.
    if (event.metaKey || event.ctrlKey) {
      event.preventDefault();
      send();
    }
  }, [composing, send]);

  return (
    <div
      ref={composerRef}
      className="flint-items-panel__reply-composer"
      data-openbitfun-component="items-panel"
      data-openbitfun-part="replyComposer"
      data-openbitfun-state={[offline ? 'offline' : '', disabled ? 'closed' : ''].filter(Boolean).join(' ') || undefined}
      data-testid="item-reply-composer"
    >
      <fieldset disabled={inactive} className="flint-items-panel__reply-fields">
        {quotedBody !== null && quotedBody !== undefined && (
          <div className="flint-items-panel__quote-row" data-testid="item-reply-quote">
            <span className="flint-items-panel__quote-body">{quotedBody}</span>
            <button
              type="button"
              className="flint-items-panel__quote-clear"
              aria-label={t('itemsPanel.clearQuote')}
              data-testid="item-reply-quote-clear"
              onClick={onClearQuote}
            >
              <X size={11} />
            </button>
          </div>
        )}
        {images.length > 0 && (
          <div className="flint-items-panel__attachment-strip" data-testid="item-attachment-strip">
            {images.map((image, index) => (
              <span
                key={`${image.name}:${index}`}
                className="flint-items-panel__attachment-chip"
                data-openbitfun-component="items-panel"
                data-openbitfun-part="attachmentChip"
                data-testid="item-attachment-chip"
              >
                {image.dataUrl && image.mime.startsWith('image/')
                  ? <img src={image.dataUrl} alt={image.name} />
                  : <span className="flint-items-panel__attachment-name">{image.name}</span>}
                <span className="flint-items-panel__attachment-marker">[Image #{index + 1}]</span>
                <button
                  type="button"
                  className="flint-items-panel__attachment-remove"
                  aria-label={t('itemsPanel.removeAttachment', { name: image.name })}
                  data-testid={`item-attachment-remove-${index}`}
                  onClick={() => setImages(current => current.filter((_, candidate) => candidate !== index))}
                >
                  <X size={10} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="flint-items-panel__reply-row">
          <Tooltip content={t('itemsPanel.attachImage')}>
            <button
              type="button"
              className="flint-items-panel__attach-btn"
              aria-label={t('itemsPanel.attachImage')}
              data-testid="item-attach-image"
              onClick={() => fileInputRef.current?.click()}
            >
              <ImagePlus size={13} />
            </button>
          </Tooltip>
          <textarea
            ref={textareaRef}
            className="flint-items-panel__reply-input"
            data-testid="item-reply-input"
            rows={1}
            value={draft}
            placeholder={placeholder ?? t('itemsPanel.replyPlaceholder')}
            aria-label={t('itemsPanel.replyAriaLabel')}
            onChange={event => setDraft(event.target.value)}
            onPaste={handlePaste}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            className="flint-items-panel__reply-send"
            data-testid="item-reply-send"
            disabled={offline || (!draft.trim() && images.length === 0)}
            onClick={send}
          >
            {t('itemsPanel.replySend')}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          aria-hidden="true"
          tabIndex={-1}
          onChange={event => {
            handleFiles(event.target.files);
            event.target.value = '';
          }}
        />
      </fieldset>
    </div>
  );
}

/** Exposed for the detail shell's keydown routing. */
export function focusItemReplyComposer(): void {
  (document.querySelector<HTMLElement>('[data-testid="item-reply-input"]'))?.focus();
}

export default ItemReplyComposer;
