import { HostPendingQueuePanel } from './HostPendingQueuePanel';
import { hostQueueSupported, hostDialogQueue } from '../services/hostDialogQueue';
import { getActiveSurfaceScope, isSurfaceChangedError, onSurfaceActivated } from '@/infrastructure/peer-device/deviceSurface';
import { isSystemWakeupOrigin } from '@/core/orchestration/types';
import { useOrchestrationStore } from '@/core/orchestration/useOrchestrationStore';
/**
 * Pending queue panel (Scheme A)
 *
 * Renders an independent, detached floating card above the composer whenever
 * 1+ user messages are queued. Empty queue renders nothing.
 * Each queued row shows a subtle leading dot, single-line truncated message
 * text (click text to restore draft back to the composer), and two crisp
 * thin-stroke icon buttons on the right: Zap (steer now) + X (remove).
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Paperclip, X, Zap } from 'lucide-react';
import { Icon, IconButton, OverflowText, Tooltip } from '@openbitfun/ui';
import { stateMachineManager } from '../state-machine';
import { pendingQueueManager } from '../services/flow-chat-manager/PendingQueueModule';
import { FlowChatManager } from '../services/FlowChatManager';
import { interruptedTurnRecoveryGate } from '../services/interruptedTurnRecoveryGate';
import { notificationService } from '../../shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import type { QueuedMessage } from '../types/flow-chat';
import { getQueuedMessageAttachmentCount } from '../utils/pendingQueuePresentation';
import './PendingQueuePanel.scss';
import {
  ChatComposerQueue,
  ChatComposerQueueAttachmentBadge,
  ChatComposerQueueItem,
  ChatComposerQueueItemActions,
  ChatComposerQueueItemContent,
  ChatComposerQueueItemMessage,
  ChatComposerQueueItemStatus,
  ChatComposerQueueList,
  type ChatComposerQueueItemState,
} from '@openbitfun/ui/flow-chat';

const log = createLogger('PendingQueuePanel');

interface PendingQueuePanelProps {
  sessionId: string | undefined;
  flintAcpQueue?: boolean;
  className?: string;
  onRestoreToComposer: (item: QueuedMessage) => boolean;
}

function isSendingQueuedMessage(item: QueuedMessage): boolean {
  return item.status === 'sending' || item.status === 'sending_now';
}

/** A send in progress outranks a failure from an earlier attempt. */
function isFailedQueuedMessage(item: QueuedMessage): boolean {
  return !isSendingQueuedMessage(item)
    && (item.status === 'failed' || (item.retryCount ?? 0) > 0);
}

function LegacyPendingQueuePanel({
  sessionId,
  flintAcpQueue,
  className,
  onRestoreToComposer,
}: PendingQueuePanelProps): JSX.Element | null {
  const { t } = useTranslation('flow-chat');
  const sendNowInFlightIdsRef = useRef(new Set<string>());
  const [activeHostAction, setActiveHostAction] = useState<string>();
  const hostAction = useRef<string>();
  const hostItems = useOrchestrationStore(state =>
    flintAcpQueue && sessionId ? state.queueBySession[sessionId] : undefined);
  useEffect(() => {
    if (flintAcpQueue && sessionId) {
      void useOrchestrationStore.getState().loadQueue(sessionId)
        .catch(error => log.warn('Failed to load the ACP queue', { sessionId, error }));
    }
  }, [flintAcpQueue, sessionId]);
  const runHostAction = async (id: string, action: () => Promise<void>) => {
    if (hostAction.current) return;
    hostAction.current = id;
    setActiveHostAction(id);
    try {
      await action();
    } catch (error) {
      if (!isSurfaceChangedError(error)) {
        log.error('ACP queue action failed', { sessionId, id, error });
        notificationService.error(String(error));
      }
    } finally {
      hostAction.current = undefined;
      setActiveHostAction(undefined);
    }
  };
  const cancelHostItem = async (item: QueuedMessage) => {
    const store = useOrchestrationStore.getState();
    if (await store.cancelQueueMessage(item.sessionId, item.id)) return true;
    notificationService.error(t('pendingQueue.errors.cancelFailed'));
    await store.loadQueue(item.sessionId);
    return false;
  };
  useSyncExternalStore(
    interruptedTurnRecoveryGate.subscribe,
    interruptedTurnRecoveryGate.getSnapshot,
    interruptedTurnRecoveryGate.getSnapshot,
  );
  const recoveryInFlight = interruptedTurnRecoveryGate.isSessionInFlight(sessionId);
  const [items, setItems] = useState<QueuedMessage[]>(() =>
    sessionId ? pendingQueueManager.list(sessionId) : [],
  );
  useEffect(() => {
    if (!sessionId) {
      setItems([]);
      return;
    }
    setItems(pendingQueueManager.list(sessionId));
    const unsubscribe = pendingQueueManager.subscribe((sid, snapshot) => {
      if (sid === sessionId) setItems(snapshot);
    });
    return unsubscribe;
  }, [sessionId]);

  const handleRestoreToComposer = useCallback(
    (item: QueuedMessage) => {
      if (!sessionId) return;
      if (onRestoreToComposer(item)) {
        pendingQueueManager.remove(sessionId, item.id);
      }
    },
    [onRestoreToComposer, sessionId],
  );

  const handleDelete = useCallback(
    (item: QueuedMessage) => {
      if (!sessionId) return;
      pendingQueueManager.remove(sessionId, item.id);
    },
    [sessionId],
  );

  const handleSendNow = useCallback(
    async (item: QueuedMessage) => {
      if (!sessionId || recoveryInFlight) return;
      if (sendNowInFlightIdsRef.current.has(item.id)) return;
      sendNowInFlightIdsRef.current.add(item.id);
      const surfaceScope = getActiveSurfaceScope();

      try {
        const machine = stateMachineManager.get(sessionId);
        const dialogTurnId = machine?.getContext().currentDialogTurnId ?? null;

        // Send now means "run this next", not "append it to the running turn".
        // Stop the active turn first so the clicked message actually executes
        // instead of leaving the user watching the old turn keep streaming.
        if (dialogTurnId) {
          pendingQueueManager.setStatus(sessionId, item.id, 'sending_now');
          try {
            surfaceScope.assertCurrent('cancel active turn');
            await FlowChatManager.getInstance().cancelSessionTask(sessionId);
          } catch (err) {
            if (isSurfaceChangedError(err)) {
              pendingQueueManager.setStatus(sessionId, item.id, 'queued');
              return;
            }
            // The turn may have settled on its own. Promote anyway; the drain
            // path below dispatches as soon as the session is idle.
            log.warn('Failed to cancel the active turn before sending now', {
              sessionId,
              itemId: item.id,
              err,
            });
            pendingQueueManager.setStatus(sessionId, item.id, 'queued');
          }
        }

        // Move the item to the head and send it at the first opportunity: right
        // now if the session is idle, otherwise the IDLE drain listener picks
        // it up the moment the cancelled turn settles.
        try {
          surfaceScope.assertCurrent('promote queued message');
          if (!pendingQueueManager.promoteForExplicitDrain(sessionId, item.id)) {
            log.warn('Send now item is no longer queued', { sessionId, itemId: item.id });
            return;
          }
          await FlowChatManager.getInstance().drainPendingQueueForSession(sessionId, {
            allowInterruptedRecoveryAbandon: true,
          });
        } catch (err) {
          log.error('Send now fallback failed', { sessionId, itemId: item.id, err });
          notificationService.error(t('pendingQueue.errors.sendNowFailed'), { duration: 4000 });
        }
      } finally {
        sendNowInFlightIdsRef.current.delete(item.id);
      }
    },
    [recoveryInFlight, sessionId, t],
  );

  const pendingHostItems = Array.isArray(hostItems)
    ? hostItems.filter(item => Boolean(item) && item.status === 'pending' && !isSystemWakeupOrigin(item.origin))
    : [];
  const hostIds = new Set(pendingHostItems.map(item => item.id));
  const visibleItems: QueuedMessage[] = [...items, ...pendingHostItems.map(item => {
    const rawDraft = item.composerDraft as unknown;
    const normalizedDraft = rawDraft && typeof rawDraft === 'object' && !Array.isArray(rawDraft)
      ? {
          value: typeof (rawDraft as { value?: unknown }).value === 'string'
            ? (rawDraft as { value: string }).value
            : item.content,
          contexts: Array.isArray((rawDraft as { contexts?: unknown }).contexts)
            ? (rawDraft as { contexts: NonNullable<QueuedMessage['composerDraft']>['contexts'] }).contexts
            : [],
          pendingLargePastes: (rawDraft as { pendingLargePastes?: unknown }).pendingLargePastes
            && typeof (rawDraft as { pendingLargePastes?: unknown }).pendingLargePastes === 'object'
            && !Array.isArray((rawDraft as { pendingLargePastes?: unknown }).pendingLargePastes)
            ? (rawDraft as { pendingLargePastes: Record<string, string> }).pendingLargePastes
            : {},
        }
      : undefined;
    return {
      id: item.id,
      sessionId: item.sessionId,
      content: item.content,
      displayMessage: normalizedDraft?.value,
      composerDraft: normalizedDraft,
      timestamp: Date.parse(item.createdAt),
      status: item.mode === 'steer' ? 'sending_now' as const : 'queued' as const,
      retryCount: 0,
    };
  })];

  if (!sessionId || visibleItems.length === 0) {
    return null;
  }

  const renderItem = (item: QueuedMessage) => {
    const isSendingNow = item.status === 'sending_now';
    const isSending = isSendingQueuedMessage(item);
    const isHostItem = hostIds.has(item.id);
    const isHostActionPending = isHostItem && activeHostAction !== undefined;
    const restoreHostItem = async () => {
      const scope = getActiveSurfaceScope();
      if (!await cancelHostItem(item)) return;
      // The composer may become occupied while the queue cancellation is pending.
      if (!scope.isCurrent() || !onRestoreToComposer(item)) {
        pendingQueueManager.enqueueForSurface(scope.surfaceId, {
          sessionId: item.sessionId, content: item.content, displayMessage: item.displayMessage,
          composerDraft: item.composerDraft, retryCount: 1, initialStatus: 'failed',
        });
      }
    };
    const isFailed = isFailedQueuedMessage(item);
    const previewText = item.displayMessage ?? item.content;
    const attachmentCount = isHostItem
      ? (Array.isArray(item.composerDraft?.contexts)
          ? item.composerDraft.contexts.filter(context => context?.type === 'image').length
          : 0)
      : getQueuedMessageAttachmentCount(item);
    const itemState: ChatComposerQueueItemState = isSending
      ? 'sending'
      : isFailed
        ? 'failed'
        : 'default';
    const itemClass = [
      'openbitfun-pending-queue-panel__item',
      isSending && 'openbitfun-pending-queue-panel__item--sending',
      isFailed && 'openbitfun-pending-queue-panel__item--failed',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <ChatComposerQueueItem
        className={itemClass}
        data-openbitfun-product-component="pending-queue-panel"
        data-openbitfun-product-part="item"
        data-openbitfun-state={itemState === 'default' ? undefined : itemState}
        key={item.id}
        state={itemState}
        leadingIcon={(
          <span
            className={`openbitfun-pending-queue-panel__dot openbitfun-pending-queue-panel__dot--${itemState}`}
            aria-hidden="true"
          />
        )}
      >
        <ChatComposerQueueItemContent
          data-openbitfun-product-component="pending-queue-panel"
          data-openbitfun-product-part="content"
        >
          <ChatComposerQueueItemMessage>
            {isSending ? (
              <OverflowText
                behavior="fade"
                className="openbitfun-pending-queue-panel__preview"
                data-openbitfun-product-component="pending-queue-panel"
                data-openbitfun-product-part="preview"
                data-overflow-trigger
                tabIndex={0}
              >
                {previewText || t('pendingQueue.emptyPlaceholder')}
              </OverflowText>
            ) : (
              <button
                type="button"
                className="openbitfun-pending-queue-panel__preview-edit"
                data-openbitfun-product-component="pending-queue-panel"
                data-openbitfun-product-part="preview"
                data-overflow-trigger
                tabIndex={0}
                aria-label={t('pendingQueue.actions.edit')}
                title={t('pendingQueue.actions.edit')}
                onClick={() => isHostItem
                  ? void runHostAction(item.id, restoreHostItem)
                  : handleRestoreToComposer(item)}
              >
                <OverflowText behavior="fade">
                  {previewText || t('pendingQueue.emptyPlaceholder')}
                </OverflowText>
              </button>
            )}
            <ChatComposerQueueAttachmentBadge
              count={attachmentCount}
              icon={<Icon glyph={Paperclip} size="xs" />}
              label={t('pendingQueue.attachmentCount', { count: attachmentCount })}
            />
          </ChatComposerQueueItemMessage>
          {isSending ? (
            <ChatComposerQueueItemStatus
              data-openbitfun-product-component="pending-queue-panel"
              data-openbitfun-product-part="status"
            >
              {isSendingNow ? t('pendingQueue.statusSending') : t('pendingQueue.statusQueuedSending')}
            </ChatComposerQueueItemStatus>
          ) : isFailed ? (
            <ChatComposerQueueItemStatus
              data-openbitfun-product-component="pending-queue-panel"
              data-openbitfun-product-part="status"
              tone="danger"
            >
              {t('pendingQueue.statusFailed')}
            </ChatComposerQueueItemStatus>
          ) : null}
        </ChatComposerQueueItemContent>

        <ChatComposerQueueItemActions
          data-openbitfun-product-component="pending-queue-panel"
          data-openbitfun-product-part="actions"
        >
          <Tooltip content={t('pendingQueue.tooltip.sendNow')}>
            <IconButton
              data-openbitfun-product-component="pending-queue-panel"
              data-openbitfun-product-part="action"
              data-testid="pending-queue-steer"
              size="xs"
              variant="annotation"
              aria-label={t('pendingQueue.actions.sendNow')}
              icon={<Icon glyph={Zap} size="sm" />}
              disabled={isSending || recoveryInFlight || isHostActionPending}
              onClick={() => isHostItem
                ? void runHostAction(item.id, () =>
                    useOrchestrationStore.getState().preemptQueueMessage(item.sessionId, item.id))
                : void handleSendNow(item)}
            />
          </Tooltip>
          <Tooltip content={t('pendingQueue.actions.delete')}>
            <IconButton
              data-openbitfun-product-component="pending-queue-panel"
              data-openbitfun-product-part="action"
              data-testid="pending-queue-remove"
              size="xs"
              variant="annotation"
              aria-label={t('pendingQueue.actions.delete')}
              icon={<Icon glyph={X} size="sm" />}
              disabled={isSending || isHostActionPending}
              onClick={() => isHostItem
                ? void runHostAction(item.id, async () => {
                    await cancelHostItem(item);
                  })
                : handleDelete(item)}
            />
          </Tooltip>
        </ChatComposerQueueItemActions>
      </ChatComposerQueueItem>
    );
  };

  return (
    <ChatComposerQueue
      aria-label={t('pendingQueue.label', { count: visibleItems.length })}
      className={`openbitfun-pending-queue-panel ${className ?? ''}`.trim()}
      data-openbitfun-product-component="pending-queue-panel"
      data-openbitfun-product-part="root"
      data-testid="pending-queue-panel"
      onClick={e => {
        e.stopPropagation();
      }}
    >
      <ChatComposerQueueList
        data-openbitfun-product-component="pending-queue-panel"
        data-openbitfun-product-part="list"
      >
        {visibleItems.map(renderItem)}
      </ChatComposerQueueList>
    </ChatComposerQueue>
  );
}

export default PendingQueuePanel;

export function PendingQueuePanel(props: PendingQueuePanelProps): JSX.Element | null {
  const [, setRevision] = useState(0);
  useEffect(() => onSurfaceActivated(() => setRevision(value => value + 1)), []);
  const supported = props.sessionId && hostQueueSupported(props.sessionId);
  const scope = getActiveSurfaceScope();
  const { t } = useTranslation('flow-chat');
  return (
    <>
      {supported && props.sessionId && pendingQueueManager.list(props.sessionId).length > 0 && (
        <p className="openbitfun-pending-queue-panel__legacy-note" data-openbitfun-product-component="pending-queue-panel" data-openbitfun-product-part="status">
          {t('hostQueue.legacy')}
        </p>
      )}
      {supported && props.sessionId && (
        <HostPendingQueuePanel
          key={`${scope.surfaceId}:${scope.epoch}:${props.sessionId}`}
          queue={hostDialogQueue(props.sessionId)}
          onRestore={props.onRestoreToComposer}
        />
      )}
      <LegacyPendingQueuePanel {...props} />
    </>
  );
}
