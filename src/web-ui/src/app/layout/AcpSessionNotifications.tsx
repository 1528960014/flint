import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, Icon, IconButton, OverlayLayer, OverlayRegion } from '@openbitfun/ui';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { notificationService } from '@/shared/notification-system';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import type { AcpSessionStartupDetail } from '@/flow_chat/services/acpSessionStartup';
import { createLogger } from '@/shared/utils/logger';
import './AcpSessionNotifications.scss';

const log = createLogger('AcpSessionNotifications');

const READY_HOLD_MS = 520;
const EXIT_DURATION_MS = 190;
const COMPOSER_GAP_PX = 12;
const FALLBACK_BOTTOM_PX = 24;

type PillStatus = 'loading' | 'ready' | 'error';

interface AcpStartupItem {
  requestId: string;
  clientId: string;
  action: 'create' | 'restore';
  status: PillStatus;
  exiting: boolean;
  error?: string;
  workspaceId?: string;
  scope: AcpSessionStartupDetail['scope'];
  retry?: AcpSessionStartupDetail['retry'];
}

interface AnchorPosition {
  left: string;
  bottom: string;
}

const CLIENT_DISPLAY_NAMES: Record<string, string> = {
  antigravity: 'Antigravity',
  omp: 'Oh My Pi',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  dsh: 'DSH',
};

function formatClientDisplayName(clientId: string): string {
  const trimmed = clientId.trim();
  const mapped = CLIENT_DISPLAY_NAMES[trimmed.toLowerCase()];
  if (mapped) return mapped;
  if (!trimmed) return 'Agent';
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function pickVisibleElement(selector: string): HTMLElement | null {
  const candidates = Array.from(document.querySelectorAll<HTMLElement>(selector));
  let best: { el: HTMLElement; rect: DOMRect } | null = null;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
    if (!best || rect.bottom > best.rect.bottom) {
      best = { el, rect };
    }
  }
  return best?.el ?? null;
}

function measureAnchorPosition(): AnchorPosition {
  const viewportWidth = window.innerWidth || 0;
  const viewportHeight = window.innerHeight || 0;
  if (viewportWidth <= 0 || viewportHeight <= 0) {
    return { left: '50%', bottom: `${FALLBACK_BOTTOM_PX}px` };
  }

  const composerBox = pickVisibleElement('.openbitfun-chat-input__box');
  if (composerBox) {
    const rect = composerBox.getBoundingClientRect();
    const centerX = Math.round(rect.left + rect.width / 2);
    const bottomPx = Math.max(FALLBACK_BOTTOM_PX, Math.round(viewportHeight - rect.top + COMPOSER_GAP_PX));
    return { left: `${centerX}px`, bottom: `${bottomPx}px` };
  }

  const sceneSurface = pickVisibleElement('.openbitfun-workspace-body__scene-surface');
  if (sceneSurface) {
    const rect = sceneSurface.getBoundingClientRect();
    const centerX = Math.round(rect.left + rect.width / 2);
    return { left: `${centerX}px`, bottom: `${FALLBACK_BOTTOM_PX}px` };
  }

  return { left: '50%', bottom: `${FALLBACK_BOTTOM_PX}px` };
}

export function AcpSessionNotifications(): React.ReactElement | null {
  const { t } = useI18n('common');
  const [items, setItems] = useState<AcpStartupItem[]>([]);
  const [anchor, setAnchor] = useState<AnchorPosition>({ left: '50%', bottom: `${FALLBACK_BOTTOM_PX}px` });
  const timersRef = useRef(new Map<string, number>());
  const activeRequestIdsRef = useRef(new Set<string>());

  const clearTimer = useCallback((key: string) => {
    const timer = timersRef.current.get(key);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timersRef.current.delete(key);
    }
  }, []);

  const clearAllTimers = useCallback(() => {
    timersRef.current.forEach(timer => window.clearTimeout(timer));
    timersRef.current.clear();
  }, []);

  const scheduleExit = useCallback((requestId: string, delayMs = 0) => {
    clearTimer(`hold:${requestId}`);
    clearTimer(`exit:${requestId}`);
    const beginExit = () => {
      setItems(prev => prev.map(item => (
        item.requestId === requestId ? { ...item, exiting: true } : item
      )));
      const removeTimer = window.setTimeout(() => {
        timersRef.current.delete(`exit:${requestId}`);
        activeRequestIdsRef.current.delete(requestId);
        setItems(prev => prev.filter(item => item.requestId !== requestId));
      }, EXIT_DURATION_MS);
      timersRef.current.set(`exit:${requestId}`, removeTimer);
    };

    if (delayMs > 0) {
      const holdTimer = window.setTimeout(() => {
        timersRef.current.delete(`hold:${requestId}`);
        beginExit();
      }, delayMs);
      timersRef.current.set(`hold:${requestId}`, holdTimer);
    } else {
      beginExit();
    }
  }, [clearTimer]);

  const dismissItem = useCallback((requestId: string) => {
    scheduleExit(requestId, 0);
  }, [scheduleExit]);

  useEffect(() => {
    const clearAll = () => {
      clearAllTimers();
      activeRequestIdsRef.current.clear();
      setItems([]);
    };
    const unsubscribe = onSurfaceActivated(clearAll);

    const handle = (event: Event) => {
      const detail = (event as CustomEvent<AcpSessionStartupDetail>).detail;
      if (!detail?.scope?.isCurrent()) return;

      clearTimer(`hold:${detail.requestId}`);
      clearTimer(`exit:${detail.requestId}`);

      if (detail.phase === 'start') {
        activeRequestIdsRef.current.add(detail.requestId);
        const next: AcpStartupItem = {
          requestId: detail.requestId,
          clientId: detail.clientId,
          action: detail.action,
          status: 'loading',
          exiting: false,
          workspaceId: detail.workspaceId,
          scope: detail.scope,
          retry: detail.retry,
        };
        setItems(prev => {
          const exists = prev.some(item => item.requestId === detail.requestId);
          return exists
            ? prev.map(item => (item.requestId === detail.requestId ? next : item))
            : [...prev, next];
        });
        return;
      }

      if (detail.cancelled) {
        if (activeRequestIdsRef.current.has(detail.requestId)) {
          scheduleExit(detail.requestId, 0);
        }
        return;
      }

      if (detail.succeeded === false) {
        activeRequestIdsRef.current.add(detail.requestId);
        const nextError: AcpStartupItem = {
          requestId: detail.requestId,
          clientId: detail.clientId,
          action: detail.action,
          status: 'error',
          exiting: false,
          error: detail.error,
          workspaceId: detail.workspaceId,
          scope: detail.scope,
          retry: detail.retry,
        };
        setItems(prev => {
          const exists = prev.some(item => item.requestId === detail.requestId);
          return exists
            ? prev.map(item => (item.requestId === detail.requestId ? nextError : item))
            : [...prev, nextError];
        });
        return;
      }

      // Transition smoothly to ready check before gently lifting out.
      if (activeRequestIdsRef.current.has(detail.requestId)) {
        setItems(prev => prev.map(item => (
          item.requestId === detail.requestId
            ? { ...item, status: 'ready', exiting: false }
            : item
        )));
        scheduleExit(detail.requestId, READY_HOLD_MS);
      }
    };

    window.addEventListener('openbitfun:acp-session-creation', handle);
    return () => {
      window.removeEventListener('openbitfun:acp-session-creation', handle);
      unsubscribe();
      clearAllTimers();
    };
  }, [clearAllTimers, clearTimer, scheduleExit]);

  const hasItems = items.length > 0;
  useLayoutEffect(() => {
    if (!hasItems) return;
    const updateAnchor = () => {
      const next = measureAnchorPosition();
      setAnchor(prev => (prev.left === next.left && prev.bottom === next.bottom ? prev : next));
    };
    updateAnchor();
    const rafId = window.requestAnimationFrame(updateAnchor);
    window.addEventListener('resize', updateAnchor);

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(updateAnchor)
      : null;
    if (observer) {
      const composerBox = pickVisibleElement('.openbitfun-chat-input__box');
      const sceneSurface = pickVisibleElement('.openbitfun-workspace-body__scene-surface');
      if (composerBox) observer.observe(composerBox);
      if (sceneSurface) observer.observe(sceneSurface);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updateAnchor);
      observer?.disconnect();
    };
  }, [hasItems]);

  const handleRetry = useCallback((item: AcpStartupItem) => {
    dismissItem(item.requestId);
    if (!item.scope.isCurrent() || !item.retry) return;
    void item.retry().then(async sessionId => {
      if (sessionId && item.scope.isCurrent()) {
        try {
          await openMainSession(sessionId, { workspaceId: item.workspaceId });
        } catch (error) {
          if (item.scope.isCurrent()) {
            notificationService.error(error instanceof Error ? error.message : String(error));
          }
        }
      }
    }).catch(error => log.warn('ACP session retry failed', { error }));
  }, [dismissItem]);

  if (!hasItems) {
    return null;
  }

  return (
    <OverlayRegion>
      <div
        className="acp-startup-dock"
        data-openbitfun-component="acp-startup-dock"
        style={{
          '--acp-startup-left': anchor.left,
          '--acp-startup-bottom': anchor.bottom,
        } as React.CSSProperties}
      >
        {items.map(item => {
          const brandName = formatClientDisplayName(item.clientId);
          const isError = item.status === 'error';
          const isReady = item.status === 'ready';
          const loadingMessage = t(
            item.action === 'restore'
              ? 'nav.workspaces.initializingAcpSession'
              : 'nav.workspaces.startingAcpSession',
          );
          const message = isError
            ? (item.error || t('nav.workspaces.acpSessionStartFailed'))
            : isReady
              ? t('nav.workspaces.acpSessionStarted')
              : loadingMessage;

          return (
            <OverlayLayer key={item.requestId} passive open={!item.exiting}>
              <div
                className={[
                  'acp-startup-pill',
                  `acp-startup-pill--${item.status}`,
                  item.exiting ? 'acp-startup-pill--exiting' : '',
                ].filter(Boolean).join(' ')}
                data-openbitfun-component="acp-startup-pill"
                data-openbitfun-state={item.status}
                role={isError ? 'alert' : 'status'}
                aria-live={isError ? 'assertive' : 'polite'}
                aria-atomic="true"
              >
                <span className="acp-startup-pill__indicator" aria-hidden="true">
                  {item.status === 'loading' && (
                    <>
                      <span className="acp-startup-pill__pulse" />
                      <svg
                        className="acp-startup-pill__ring"
                        viewBox="0 0 20 20"
                        fill="none"
                        data-openbitfun-component="spinner"
                      >
                        <circle
                          className="acp-startup-pill__ring-track"
                          cx="10"
                          cy="10"
                          r="7.5"
                          strokeWidth="2"
                        />
                        <path
                          className="acp-startup-pill__ring-arc"
                          d="M10 2.5A7.5 7.5 0 0 1 17.5 10"
                          strokeWidth="2"
                        />
                      </svg>
                    </>
                  )}
                  {isReady && <CheckCircle2 size={16} className="acp-startup-pill__check" />}
                  {isError && <AlertCircle size={16} className="acp-startup-pill__error-icon" />}
                </span>

                <div className="acp-startup-pill__body">
                  {isError ? (
                    <>
                      <div className="acp-startup-pill__header">
                        <span className="acp-startup-pill__brand">{brandName}</span>
                        <span className="acp-startup-pill__sep" aria-hidden="true" />
                        <span className="acp-startup-pill__error-title">
                          {t('nav.workspaces.acpSessionStartFailed')}
                        </span>
                      </div>
                      <div className="acp-startup-pill__message">{message}</div>
                      {item.retry && (
                        <div className="acp-startup-pill__actions">
                          <Button
                            variant="outline"
                            tone="neutral"
                            size="sm"
                            onClick={() => handleRetry(item)}
                          >
                            {t('nav.workspaces.retryAcpSession')}
                          </Button>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="acp-startup-pill__brand">{brandName}</span>
                      <span className="acp-startup-pill__sep" aria-hidden="true" />
                      <span className="acp-startup-pill__message">{message}</span>
                    </>
                  )}
                </div>

                {isError && (
                  <span className="acp-startup-pill__close">
                    <IconButton
                      shape="circle"
                      size="xs"
                      variant="quiet"
                      onClick={() => dismissItem(item.requestId)}
                      aria-label={t('actions.close')}
                      icon={<Icon name="xmark" size="sm" />}
                    />
                  </span>
                )}
              </div>
            </OverlayLayer>
          );
        })}
      </div>
    </OverlayRegion>
  );
}
