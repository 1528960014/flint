import React, { useCallback, useId, useMemo, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import { OverflowText, Tooltip, Icon } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import {
  getAiErrorPresentation,
  normalizeAiErrorDetail,
  type AiErrorAction,
  type AiErrorDetail,
} from '@/shared/ai-errors/aiErrorPresenter';
import { flowChatManager } from '../../services/FlowChatManager';
import type { DialogTurn } from '../../types/flow-chat';
import './TurnFailureNoticeItem.scss';

interface TurnFailureNoticeItemProps {
  error: string;
  errorDetail?: AiErrorDetail;
  /** Dialog turn owning this failure; enables the retry action. */
  turnId?: string;
}

/** Action codes this component can actually perform; the rest stay hidden. */
const SUPPORTED_ACTION_CODES = new Set<AiErrorAction['code']>([
  'retry',
  'wait_and_retry',
  'continue',
  'copy_diagnostics',
]);

export const TurnFailureNoticeItem: React.FC<TurnFailureNoticeItemProps> = ({ error, errorDetail, turnId }) => {
  const { t } = useI18n(['flow-chat', 'errors']);
  const [isOpen, setIsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const detail = useMemo(
    () => normalizeAiErrorDetail(errorDetail ?? { rawMessage: error }, error),
    [error, errorDetail],
  );
  const presentation = useMemo(() => getAiErrorPresentation(detail), [detail]);
  const rawError = detail.rawMessage ?? error;
  const detailsId = useId();
  const facts = [
    { label: t('turnFailure.provider'), value: detail.provider },
    { label: t('turnFailure.errorCode'), value: detail.providerCode },
    { label: t('turnFailure.httpStatus'), value: detail.httpStatus?.toString() },
    { label: t('turnFailure.requestId'), value: detail.requestId },
  ].filter((fact): fact is { label: string; value: string } => Boolean(fact.value));

  const copyRawError = useCallback(async () => {
    if (!rawError) return;
    try {
      await navigator.clipboard.writeText(rawError);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access is best-effort and does not affect the visible diagnostic.
    }
  }, [rawError]);

  const copyDiagnostics = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(rawError ? `${presentation.diagnostics}\n${rawError}` : presentation.diagnostics);
    } catch {
      // Clipboard access is best-effort and does not affect the visible diagnostic.
    }
  }, [presentation.diagnostics, rawError]);

  const retryTurn = useCallback(async () => {
    if (!turnId || retrying) return;
    const state = flowChatManager.getFlowChatState();
    for (const session of state.sessions.values()) {
      const turn = session.dialogTurns.find(item => item.id === turnId);
      if (!turn) continue;
      // Hard guard: a materialized placeholder turn carries no real user input;
      // resending it would fabricate a message the user never typed.
      if (turn.undeliveredUserMessage) return;
      const content = turn.userMessage?.content?.trim();
      if (!content) return;
      setRetrying(true);
      try {
        await flowChatManager.sendMessage(
          content,
          session.sessionId,
          turn.userMessage.content,
          turn.agentType || session.mode,
        );
      } finally {
        setRetrying(false);
      }
      return;
    }
  }, [turnId, retrying]);

  const handleAction = useCallback((action: AiErrorAction) => {
    if (action.code === 'copy_diagnostics') {
      void copyDiagnostics();
      return;
    }
    void retryTurn();
  }, [copyDiagnostics, retryTurn]);

  // Render-time projection lookup: the materialized marker is set before the
  // failure card enters the virtual list, so a non-reactive read is enough to
  // hide the retry affordance (the hard guard above keeps correctness even if
  // the projection updates later without a re-render).
  const isUndeliveredPlaceholder = useMemo(() => {
    if (!turnId) return false;
    const state = flowChatManager.getFlowChatState();
    for (const session of state.sessions.values()) {
      const turn: DialogTurn | undefined = session.dialogTurns.find(item => item.id === turnId);
      if (turn) return turn.undeliveredUserMessage === true;
    }
    return false;
  }, [turnId]);

  const actions = presentation.actions.filter(action => {
    if (!SUPPORTED_ACTION_CODES.has(action.code)) return false;
    // Keep diagnostics copyable; never offer resending a placeholder message.
    if (isUndeliveredPlaceholder && action.code !== 'copy_diagnostics') return false;
    return true;
  });

  return (
    <section data-openbitfun-component="turn-failure-notice" data-openbitfun-part="root" data-openbitfun-state={[isOpen && 'open', copied && 'copied'].filter(Boolean).join(' ')}
      className={`turn-failure-notice turn-failure-notice--${presentation.severity}`}
      aria-label={t(presentation.titleKey)}
    >
      <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="icon" className="turn-failure-notice__icon" aria-hidden="true">
        <Icon glyph={AlertCircle} size="md" />
      </div>
      <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="content" className="turn-failure-notice__content">
        <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="header" className="turn-failure-notice__header">
          <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="summary" className="turn-failure-notice__summary">
            <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="title" className="turn-failure-notice__title">{t(presentation.titleKey)}</div>
            <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="message" className="turn-failure-notice__message"><OverflowText>{t(presentation.messageKey)}</OverflowText></div>
          </div>

          {(facts.length > 0 || rawError) && (
            <Tooltip
              content={t(isOpen ? 'turnFailure.hideDetails' : 'turnFailure.showDetails')}
              placement="top"
            >
              <button
                type="button"
                data-openbitfun-component="turn-failure-notice"
                data-openbitfun-part="toggle"
                className="turn-failure-notice__details-toggle"
                aria-expanded={isOpen}
                aria-controls={detailsId}
                aria-label={t(isOpen ? 'turnFailure.hideDetails' : 'turnFailure.showDetails')}
                onClick={() => setIsOpen(current => !current)}
              >
                {isOpen ? <Icon name="chevron-down" size="sm" /> : <Icon name="chevron-right" size="sm" />}
              </button>
            </Tooltip>
          )}
        </div>

        {actions.length > 0 && (
          <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="actions" className="turn-failure-notice__actions">
            {actions.map(action => (
              <button
                key={action.code}
                type="button"
                data-openbitfun-component="turn-failure-notice"
                data-openbitfun-part="action"
                data-openbitfun-action={action.code}
                className="turn-failure-notice__action"
                disabled={retrying && action.code !== 'copy_diagnostics'}
                onClick={() => handleAction(action)}
              >
                {t(action.labelKey)}
              </button>
            ))}
          </div>
        )}

        {isOpen && (
          <div id={detailsId} data-openbitfun-component="turn-failure-notice" data-openbitfun-part="details" className="turn-failure-notice__details">
            {facts.length > 0 && (
              <dl data-openbitfun-component="turn-failure-notice" data-openbitfun-part="facts" className="turn-failure-notice__facts">
                {facts.map(fact => (
                  <div key={fact.label} data-openbitfun-component="turn-failure-notice" data-openbitfun-part="fact" className="turn-failure-notice__fact">
                    <dt>{fact.label}</dt>
                    <dd>{fact.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {rawError && (
              <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="rawError" className="turn-failure-notice__raw-error">
                <div data-openbitfun-component="turn-failure-notice" data-openbitfun-part="rawHeader" className="turn-failure-notice__raw-error-header">
                  <span>{t('turnFailure.providerError')}</span>
                  <Tooltip content={copied ? t('turnFailure.copied') : t('turnFailure.copy')} placement="top">
                    <button
                      type="button"
                      data-openbitfun-component="turn-failure-notice"
                      data-openbitfun-part="copy"
                      className="turn-failure-notice__copy"
                      onClick={() => void copyRawError()}
                      aria-label={t('turnFailure.copy')}
                    >
                      {copied ? <Icon name="check-line" size="sm" /> : <Icon name="duplicate" size="sm" />}
                    </button>
                  </Tooltip>
                </div>
                <pre data-openbitfun-component="turn-failure-notice" data-openbitfun-part="code">{rawError}</pre>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
