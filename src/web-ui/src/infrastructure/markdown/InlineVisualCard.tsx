import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { Icon, createOverlayPortal, subscribeOverlayInteraction } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useAppearance } from '@/infrastructure/appearance';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import { createLogger } from '@/shared/utils/logger';
import {
  INLINE_VISUAL_IFRAME_SANDBOX,
  INLINE_VISUAL_THEME_MESSAGE,
  buildInlineVisualDocument,
  clampInlineVisualHeight,
  createInlineVisualNonce,
  readInlineVisualHeightMessage,
  renderTokenStyle,
  resolveInlineVisualTheme,
  type InlineVisualTheme,
} from './inlineVisualDocument';
import './InlineVisualCard.scss';

const log = createLogger('InlineVisualCard');

export interface InlineVisualCardProps {
  /** Raw HTML/SVG written by the agent. Never injected into the host DOM. */
  html: string;
  title?: string;
  /** Fence language the content came from (`html`, `svg`, `xml`). */
  sourceLanguage?: string;
  /** While the turn is streaming the iframe stays unmounted. */
  isStreaming?: boolean;
}

const COPY_RESET_MS = 1600;

function downloadVisualDocument(html: string, title: string | undefined) {
  const slug = (title ?? 'flint-visual')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'flint-visual';
  const documentHtml = buildInlineVisualDocument({ html, nonce: '', standalone: true, colorScheme: 'light' });
  const blob = new Blob([documentHtml], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${slug}.html`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * Sandboxed auto-height frame. It owns the nonce, the theme push and the
 * height bridge so the inline card and the expanded overlay stay identical.
 */
function InlineVisualFrame({ html, title, isStreaming, theme }: {
  html: string;
  title?: string;
  isStreaming: boolean;
  theme: InlineVisualTheme;
}) {
  const { t } = useI18n('components');
  const nonceRef = useRef<string | null>(null);
  if (nonceRef.current === null) nonceRef.current = createInlineVisualNonce();
  const nonce = nonceRef.current;

  // The srcdoc is built once per content revision: a theme change must not
  // reload the iframe and destroy the visual's own state. Later theme values
  // arrive over postMessage instead.
  const initialThemeRef = useRef(theme);
  const { tokens, colorScheme } = theme;
  const [frameHeight, setFrameHeight] = useState<number | null>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);

  const srcDoc = useMemo(() => {
    const initial = initialThemeRef.current;
    return buildInlineVisualDocument({ html, tokens: initial.tokens, nonce, colorScheme: initial.colorScheme });
  }, [html, nonce]);

  const postTheme = useCallback(() => {
    const target = frameRef.current?.contentWindow;
    if (!target) return;
    target.postMessage({
      type: INLINE_VISUAL_THEME_MESSAGE,
      nonce,
      css: renderTokenStyle(tokens, colorScheme),
      colorScheme,
    }, '*');
  }, [nonce, tokens, colorScheme]);

  useEffect(() => {
    if (!isStreaming) postTheme();
  }, [postTheme, isStreaming]);

  useEffect(() => {
    if (isStreaming) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const message = readInlineVisualHeightMessage(event.data);
      if (!message || message.nonce !== nonce) return;
      setFrameHeight(clampInlineVisualHeight(message.height));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [isStreaming, nonce]);

  if (isStreaming) {
    return (
      <div className="flint-visual-card__skeleton" aria-busy="true" aria-label={t('inlineVisual.loading')}>
        <span className="flint-visual-card__skeleton-line" />
        <span className="flint-visual-card__skeleton-line" />
        <span className="flint-visual-card__skeleton-line" />
      </div>
    );
  }

  const style: CSSProperties | undefined = frameHeight ? { blockSize: `${frameHeight}px` } : undefined;
  const frameTitle = title
    ? `${t('inlineVisual.label')}: ${title}`
    : t('inlineVisual.label');

  return (
    <iframe
      ref={frameRef}
      className="flint-visual-card__frame"
      title={frameTitle}
      sandbox={INLINE_VISUAL_IFRAME_SANDBOX}
      srcDoc={srcDoc}
      style={style}
      referrerPolicy="no-referrer"
      loading="lazy"
      onLoad={postTheme}
    />
  );
}

function useCopyState() {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = window.setTimeout(() => setState('idle'), COPY_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [state]);
  return [state, setState] as const;
}

export function InlineVisualCard({ html, title, sourceLanguage, isStreaming = false }: InlineVisualCardProps) {
  const { t } = useI18n('components');
  const [showSource, setShowSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useCopyState();
  const { current } = useAppearance();
  const [theme, setTheme] = useState<InlineVisualTheme>();
  const cardRef = useRef<HTMLDivElement>(null);
  const fallbackScheme = current?.mode === 'light' ? 'light' : 'dark';
  useLayoutEffect(() => {
    if (cardRef.current) setTheme(resolveInlineVisualTheme(cardRef.current, fallbackScheme));
  }, [current, fallbackScheme]);
  const overlayRef = useRef<HTMLDivElement>(null);

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(html);
      setCopyState('copied');
    } catch (error) {
      log.warn('Failed to copy inline visual source', { error: String(error) });
      setCopyState('failed');
    }
  }, [html, setCopyState]);

  const save = useCallback(() => {
    try {
      downloadVisualDocument(html, title);
    } catch (error) {
      log.warn('Failed to export inline visual', { error: String(error) });
    }
  }, [html, title]);

  useEffect(() => {
    if (!expanded) return;
    overlayRef.current?.focus();
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      setExpanded(false);
    };
    const removeOverlayKeyDown = subscribeOverlayInteraction(overlayRef, 'keydown', onKeyDown);
    return () => removeOverlayKeyDown();
  }, [expanded]);

  const copyLabel = copyState === 'copied'
    ? t('inlineVisual.copied')
    : copyState === 'failed' ? t('inlineVisual.copyFailed') : t('inlineVisual.copySource');

  const hasRenderableSource = typeof html === 'string' && html.trim().length > 0;
  if (!isStreaming && !hasRenderableSource) {
    return (
      <div
        ref={cardRef}
        className="flint-visual-card flint-visual-card--unavailable"
        data-openbitfun-component="inline-visual"
        data-openbitfun-part="root"
        data-flint-visual-source={sourceLanguage}
        data-frame-state="unavailable"
      >
        <div className="flint-visual-card__header" data-openbitfun-component="inline-visual" data-openbitfun-part="header">
          <span className="flint-visual-card__title">{title ?? t('inlineVisual.title')}</span>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className="flint-visual-card"
      data-openbitfun-component="inline-visual"
      data-openbitfun-part="root"
      data-flint-visual-source={sourceLanguage}
      data-frame-state={isStreaming ? 'streaming' : 'ready'}
    >
      <div className="flint-visual-card__header" data-openbitfun-component="inline-visual" data-openbitfun-part="header">
        {title ? <span className="flint-visual-card__title" title={title}>{title}</span> : null}
        <div className="flint-visual-card__actions" data-openbitfun-component="inline-visual" data-openbitfun-part="actions">
          <button
            type="button"
            className="flint-visual-card__action"
            aria-pressed={showSource}
            aria-label={showSource ? t('inlineVisual.previewLabel') : t('inlineVisual.source')}
            title={showSource ? t('inlineVisual.previewLabel') : t('inlineVisual.source')}
            onClick={() => setShowSource(previous => !previous)}
          >
            <Icon name={showSource ? 'eye' : 'code'} size="sm" />
          </button>
          <button
            type="button"
            className="flint-visual-card__action"
            aria-label={copyLabel}
            title={copyLabel}
            onClick={() => { void copy(); }}
          >
            <Icon name={copyState === 'copied' ? 'check-line' : 'duplicate'} size="sm" />
          </button>
          <button
            type="button"
            className="flint-visual-card__action"
            aria-label={t('inlineVisual.save')}
            title={t('inlineVisual.save')}
            onClick={save}
          >
            <Icon name="arrow-down" size="sm" />
          </button>
          <button
            type="button"
            className="flint-visual-card__action"
            aria-label={t('inlineVisual.fullscreen')}
            title={t('inlineVisual.fullscreen')}
            onClick={() => setExpanded(true)}
          >
            <Icon name="panels-top-left" size="sm" />
          </button>
        </div>
      </div>
      <div className="flint-visual-card__body" data-openbitfun-component="inline-visual" data-openbitfun-part="body">
        {showSource ? (
          <pre className="flint-visual-card__source" data-openbitfun-component="inline-visual" data-openbitfun-part="source"><code>{html}</code></pre>
        ) : theme && (
          <InlineVisualFrame html={html} title={title} isStreaming={isStreaming} theme={theme} />
        )}
      </div>
      {expanded && createOverlayPortal(
        <div
          ref={overlayRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={title ? `${t('inlineVisual.label')}: ${title}` : t('inlineVisual.label')}
          className="flint-visual-overlay"
          data-openbitfun-component="inline-visual"
          data-openbitfun-part="overlay"
        >
          <div className="flint-visual-overlay__panel" data-openbitfun-component="inline-visual" data-openbitfun-part="overlayPanel">
            <div className="flint-visual-overlay__header" data-openbitfun-component="inline-visual" data-openbitfun-part="overlayHeader">
              <span className="flint-visual-card__title">{title ?? t('inlineVisual.title')}</span>
              <button
                type="button"
                className="flint-visual-card__action"
                aria-label={t('inlineVisual.exitFullscreen')}
                title={t('inlineVisual.exitFullscreen')}
                onClick={() => setExpanded(false)}
              >
                <Icon name="xmark" size="sm" />
              </button>
            </div>
            <div className="flint-visual-overlay__body" data-openbitfun-component="inline-visual" data-openbitfun-part="overlayBody">
              {theme && <InlineVisualFrame html={html} title={title} isStreaming={isStreaming} theme={theme} />}
            </div>
          </div>
        </div>,
        getAppearanceOverlayHost(),
      )}
    </div>
  );
}

/**
 * Code block rendered for an HTML/SVG fence without the `flint-visual` marker.
 * The source stays the default; the preview is one click away.
 */
export function InlineVisualCodeBlock({ html, sourceLanguage, isStreaming = false, children }: {
  html: string;
  sourceLanguage: string;
  isStreaming?: boolean;
  children: ReactNode;
}) {
  const { t } = useI18n('components');
  const [preview, setPreview] = useState(false);
  const normalizedLanguage = sourceLanguage.toLowerCase();
  return (
    <div
      className="flint-visual-code"
      data-openbitfun-component="inline-visual"
      data-openbitfun-part="preview"
      data-preview={preview || undefined}
    >
      {preview ? (
        <InlineVisualCard html={html} sourceLanguage={normalizedLanguage} isStreaming={isStreaming} />
      ) : children}
      <button
        type="button"
        className="flint-visual-code__toggle"
        data-openbitfun-component="inline-visual"
        data-openbitfun-part="toggle"
        aria-pressed={preview}
        onClick={() => setPreview(previous => !previous)}
      >
        <Icon name={preview ? 'code' : 'eye'} size="sm" />
        <span>{preview ? t('inlineVisual.source') : t('inlineVisual.preview')}</span>
      </button>
    </div>
  );
}
