 

import React, { useEffect, useRef, useState } from 'react';
import { Button, Icon, IconButton } from '@openbitfun/ui';
import { AlertTriangle, Check, Copy, XCircle } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { Notification } from '../types';
import { notificationService } from '../services/NotificationService';
import './NotificationItem.scss';

const COPY_FEEDBACK_DURATION_MS = 1800;

export interface NotificationItemProps {
  notification: Notification;
  isExiting?: boolean;
  onPauseAutoDismiss?: (paused: boolean) => void;
}

function buildCopyText(title: string, message: string): string {
  const cleanTitle = title.trim();
  const cleanMessage = message.trim();
  if (cleanTitle && cleanMessage && cleanTitle !== cleanMessage) {
    return `${cleanTitle}\n${cleanMessage}`;
  }
  return cleanMessage || cleanTitle;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand when clipboard API is unavailable or denied.
  }

  if (typeof document === 'undefined') return false;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return typeof document.execCommand === 'function' && document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export const NotificationItem: React.FC<NotificationItemProps> = ({
  notification,
  isExiting = false,
  onPauseAutoDismiss,
}) => {
  const { id, type, title, message, messageNode, closable, actions } = notification;
  const isAssertive = type === 'error' || type === 'warning';
  const { t } = useI18n('common');
  const { t: tNotifications } = useI18n('notifications');
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copyText = buildCopyText(title, message);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  const getIcon = () => {
    switch (type) {
      case 'success':
        return <Icon name="check-circle" size="lg" />;
      case 'error':
        return <XCircle aria-hidden="true" />;
      case 'warning':
        return <AlertTriangle aria-hidden="true" />;
      case 'info':
      default:
        return <Icon name="info" size="lg" />;
    }
  };

  const handleClose = () => {
    notificationService.dismiss(id);
  };

  const handleCopy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!copyText) return;

    onPauseAutoDismiss?.(true);
    const ok = await copyTextToClipboard(copyText);
    if (!ok) {
      onPauseAutoDismiss?.(false);
      return;
    }

    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
      onPauseAutoDismiss?.(false);
    }, COPY_FEEDBACK_DURATION_MS);
  };

  const handleAction = (onClick: () => void) => {
    onClick();

    if (closable) {
      notificationService.dismiss(id);
    }
  };

  const copyLabel = copied ? tNotifications('actions.copied') : tNotifications('actions.copy');
  const hasCopyButton = copyText.length > 0;
  const hasTitle = title.trim().length > 0;
  const hasMessage = Boolean(messageNode) || message.trim().length > 0;
  const hasActions = Boolean(actions && actions.length > 0);
  const isSingleLine = (!hasTitle || !hasMessage) && !hasActions;

  const topActions = (hasCopyButton || closable) ? (
    <div
      className="notification-item__top-actions"
      data-openbitfun-component="notification"
      data-openbitfun-part="itemTopActions"
    >
      {hasCopyButton && (
        <span
          className={`notification-item__copy${copied ? ' is-copied' : ''}`}
          data-openbitfun-component="notification"
          data-openbitfun-part="itemCopy"
          data-copied={copied ? 'true' : 'false'}
        >
          <IconButton
            shape="circle"
            size="xs"
            variant="quiet"
            onClick={handleCopy}
            aria-label={copyLabel}
            title={copyLabel}
            icon={copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          />
        </span>
      )}
      {closable && (
        <span
          className="notification-item__close"
          data-openbitfun-component="notification"
          data-openbitfun-part="itemClose"
        >
          <IconButton
            shape="circle"
            size="xs"
            variant="quiet"
            onClick={handleClose}
            aria-label={t('actions.close')}
            icon={<Icon name="xmark" size="sm" />}
          />
        </span>
      )}
    </div>
  ) : null;

  return (
    <div
      className={`notification-item notification-item--${type}${closable ? ' notification-item--closable' : ''}${hasCopyButton ? ' notification-item--copyable' : ''}${isSingleLine ? ' notification-item--single-line' : ''}${isExiting ? ' notification-item--exiting' : ''}`}
      data-openbitfun-component="notification"
      data-openbitfun-part="item"
      role={isAssertive ? 'alert' : 'status'}
      aria-live={isAssertive ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <div className="notification-item__icon" data-openbitfun-component="notification" data-openbitfun-part="itemIcon">
        {getIcon()}
      </div>

      <div className="notification-item__content" data-openbitfun-component="notification" data-openbitfun-part="itemContent">
        {hasTitle ? (
          <>
            <div className="notification-item__header">
              <div className="notification-item__title" data-openbitfun-component="notification" data-openbitfun-part="itemTitle">{title}</div>
              {topActions}
            </div>
            {hasMessage && (
              <div className="notification-item__message" data-openbitfun-component="notification" data-openbitfun-part="itemMessage">{messageNode ?? message}</div>
            )}
          </>
        ) : (
          <div className="notification-item__header">
            {hasMessage && (
              <div className="notification-item__message" data-openbitfun-component="notification" data-openbitfun-part="itemMessage">{messageNode ?? message}</div>
            )}
            {topActions}
          </div>
        )}

        {hasActions && actions && (
          <div className="notification-item__actions" data-openbitfun-component="notification" data-openbitfun-part="itemActions">
            {actions.map((action, index) => (
              <Button
                key={index}
                variant={action.variant === 'primary' ? 'primary' : action.variant === 'danger' ? 'fill' : 'outline'}
                tone={action.variant === 'danger' ? 'danger' : 'neutral'}
                size="sm"
                onClick={() => handleAction(action.onClick)}
              >
                {action.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
