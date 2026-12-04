import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import { Icon } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { useAppearance } from '@/infrastructure/appearance';
import {
  SPARK_KIT_IFRAME_SANDBOX,
  SPARK_KIT_THEME_MESSAGE,
  SparkTemplateError,
  buildSparkKitDocument,
  clampSparkKitHeight,
  createSparkKitBridgeFailure,
  createSparkKitBridgeSuccess,
  createSparkKitNonce,
  readSparkKitBridgeRequest,
  readSparkKitHeightMessage,
  renderSparkKitThemeCss,
  resolveSparkKitTheme,
  subscribeSparkKitTheme,
  type SparkBridgeRequest,
  type SparkBridgeResponse,
  type SparkKitColorScheme,
  type SparkKitTheme,
} from './sparkKitBridge';
import './InlineSparkCard.scss';

export type SparkCardStatus = 'ready' | 'running' | 'error' | 'stopped';
export type SparkPermission = 'fs' | 'shell' | 'net';

export interface SparkTemplateContent {
  html?: string;
  jsx?: string;
  js?: string;
}

export interface InlineSparkCardProps {
  sparkId: string;
  title: string;
  content: SparkTemplateContent;
  status?: SparkCardStatus;
  permissions?: readonly SparkPermission[];
  pinned?: boolean;
  docked?: boolean;
  isStreaming?: boolean;
  onPin?: (sparkId: string) => void;
  onDock?: (sparkId: string) => void;
  onPopOut?: (sparkId: string) => void;
  /** Host-side implementation for `spark.flint.*`, `spark.db`, and `spark.schedule`. */
  onBridgeRequest?: (request: SparkBridgeRequest) => unknown | Promise<unknown>;
}

function permissionLabelKey(permission: SparkPermission): string {
  if (permission === 'fs') return 'card.permissions.fs';
  if (permission === 'shell') return 'card.permissions.shell';
  return 'card.permissions.net';
}

export function InlineSparkCard({
  sparkId,
  title,
  content,
  status = 'ready',
  permissions = [],
  pinned = false,
  docked = false,
  isStreaming = false,
  onPin,
  onDock,
  onPopOut,
  onBridgeRequest,
}: InlineSparkCardProps) {
  const { t } = useI18n('scenes/sparks-kit');
  const { current } = useAppearance();
  const fallbackScheme: SparkKitColorScheme = current?.mode === 'light' ? 'light' : 'dark';
  const cardRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const nonceRef = useRef<string | null>(null);
  if (nonceRef.current === null) nonceRef.current = createSparkKitNonce();
  const nonce = nonceRef.current;

  const [theme, setTheme] = useState<SparkKitTheme>(() => {
    const root = typeof document === 'undefined' ? null : document.documentElement;
    return root ? resolveSparkKitTheme(root, fallbackScheme) : { tokens: {}, colorScheme: fallbackScheme };
  });
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [frameHeight, setFrameHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const target = cardRef.current;
    if (!target) return;
    setTheme(resolveSparkKitTheme(target, fallbackScheme));
    return subscribeSparkKitTheme(target, fallbackScheme, setTheme);
  }, [fallbackScheme]);

  const documentState = useMemo(() => {
    try {
      return {
        srcDoc: buildSparkKitDocument({
          html: content.html,
          jsx: content.jsx,
          js: content.js,
          nonce,
          theme: themeRef.current,
        }),
        error: null,
      };
    } catch (error) {
      return {
        srcDoc: '',
        error: error instanceof SparkTemplateError ? error.message : String(error),
      };
    }
  }, [content.html, content.jsx, content.js, nonce]);

  useEffect(() => {
    setFrameHeight(null);
  }, [documentState.srcDoc]);

  const postTheme = useCallback(() => {
    const target = frameRef.current?.contentWindow;
    if (!target) return;
    target.postMessage({
      type: SPARK_KIT_THEME_MESSAGE,
      nonce,
      css: renderSparkKitThemeCss(theme),
      colorScheme: theme.colorScheme,
    }, '*');
  }, [nonce, theme]);

  useEffect(() => {
    if (!isStreaming && !documentState.error) postTheme();
  }, [isStreaming, documentState.error, postTheme]);

  useEffect(() => {
    if (isStreaming || documentState.error) return;
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const heightMessage = readSparkKitHeightMessage(event.data);
      if (heightMessage && heightMessage.nonce === nonce) {
        setFrameHeight(clampSparkKitHeight(heightMessage.height));
        return;
      }
      const request = readSparkKitBridgeRequest(event.data, nonce);
      if (!request) return;
      const respond = (response: SparkBridgeResponse) => {
        frame.contentWindow?.postMessage(response, '*');
      };
      if (!onBridgeRequest) {
        respond(createSparkKitBridgeFailure(
          request,
          new Error(t('card.bridgeUnavailable')),
          'SPARK_BRIDGE_UNAVAILABLE',
        ));
        return;
      }
      try {
        void Promise.resolve(onBridgeRequest(request)).then(
          result => respond(createSparkKitBridgeSuccess(request, result)),
          error => respond(createSparkKitBridgeFailure(request, error)),
        );
      } catch (error) {
        respond(createSparkKitBridgeFailure(request, error));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [documentState.error, isStreaming, nonce, onBridgeRequest, t]);

  const statusLabel = status === 'running'
    ? t('card.status.running')
    : status === 'error'
      ? t('card.status.error')
      : status === 'stopped'
        ? t('card.status.stopped')
        : t('card.status.ready');

  const permissionTitle = permissions.length
    ? `${t('card.permissions.summary')}: ${permissions.map(permission => t(permissionLabelKey(permission))).join(', ')}`
    : t('card.permissions.summary');

  const pinLabel = pinned ? t('card.actions.unpin') : t('card.actions.pin');
  const dockLabel = docked ? t('card.actions.undock') : t('card.actions.dock');
  const popOutLabel = t('card.actions.popOut');
  const unavailableLabel = t('card.actions.unavailable');

  const frameStyle: CSSProperties | undefined = frameHeight ? { blockSize: `${frameHeight}px` } : undefined;

  return (
    <div
      ref={cardRef}
      className="inline-spark-card"
      data-openbitfun-component="inline-spark-card"
      data-openbitfun-part="root"
      data-openbitfun-state={status}
      data-spark-id={sparkId}
      role="group"
      aria-label={`${t('card.label')}: ${title}`}
    >
      <div
        className="inline-spark-card__topbar"
        data-openbitfun-component="inline-spark-card"
        data-openbitfun-part="topbar"
      >
        <span
          className="inline-spark-card__status"
          data-openbitfun-component="inline-spark-card"
          data-openbitfun-part="status"
          data-state={status}
          role="status"
          aria-label={statusLabel}
          title={statusLabel}
        >
          <span className="inline-spark-card__status-dot" aria-hidden="true" />
        </span>
        <span
          className="inline-spark-card__title"
          data-openbitfun-component="inline-spark-card"
          data-openbitfun-part="title"
          title={title}
        >
          {title}
        </span>
        {permissions.length ? (
          <span
            className="inline-spark-card__permissions"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="permissions"
            title={permissionTitle}
          >
            <span className="inline-spark-card__permissions-label">{t('card.permissions.summary')}</span>
            {permissions.map(permission => (
              <span
                key={permission}
                className="inline-spark-card__permission"
                data-openbitfun-component="inline-spark-card"
                data-openbitfun-part="permission"
                data-permission={permission}
              >
                {t(permissionLabelKey(permission))}
              </span>
            ))}
          </span>
        ) : null}
        <div
          className="inline-spark-card__actions"
          data-openbitfun-component="inline-spark-card"
          data-openbitfun-part="actions"
          role="group"
          aria-label={t('card.actions.label')}
        >
          <button
            type="button"
            className="inline-spark-card__action"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="action"
            aria-label={pinLabel}
            aria-pressed={pinned}
            title={onPin ? pinLabel : unavailableLabel}
            disabled={!onPin}
            onClick={() => onPin?.(sparkId)}
          >
            <Icon name="pin" size="sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="inline-spark-card__action"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="action"
            aria-label={dockLabel}
            aria-pressed={docked}
            title={onDock ? dockLabel : unavailableLabel}
            disabled={!onDock}
            onClick={() => onDock?.(sparkId)}
          >
            <Icon name="sidebar-right" size="sm" aria-hidden="true" />
          </button>
          <button
            type="button"
            className="inline-spark-card__action"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="action"
            aria-label={popOutLabel}
            title={onPopOut ? popOutLabel : unavailableLabel}
            disabled={!onPopOut}
            onClick={() => onPopOut?.(sparkId)}
          >
            <Icon name="floating-window" size="sm" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="inline-spark-card__body"
        data-openbitfun-component="inline-spark-card"
        data-openbitfun-part="body"
      >
        {isStreaming ? (
          <div className="inline-spark-card__skeleton" aria-busy="true" aria-label={statusLabel}>
            <span className="inline-spark-card__skeleton-line" />
            <span className="inline-spark-card__skeleton-line" />
            <span className="inline-spark-card__skeleton-line" />
          </div>
        ) : documentState.error ? (
          <div
            className="inline-spark-card__error"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="error"
            role="alert"
            title={documentState.error}
          >
            {t('card.renderError')}
          </div>
        ) : (
          <iframe
            ref={frameRef}
            className="inline-spark-card__frame"
            data-openbitfun-component="inline-spark-card"
            data-openbitfun-part="frame"
            title={`${t('card.frame.label')}: ${title}`}
            sandbox={SPARK_KIT_IFRAME_SANDBOX}
            srcDoc={documentState.srcDoc}
            style={frameStyle}
            referrerPolicy="no-referrer"
            loading="lazy"
            onLoad={postTheme}
          />
        )}
      </div>
    </div>
  );
}
