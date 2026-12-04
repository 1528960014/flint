import { Button, Icon } from '@openbitfun/ui';
import React, { useState } from 'react';
import { AlertCircle, AlertTriangle, Play } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { flowChatManager } from '../../services/FlowChatManager';
import { FlowChatStore } from '../../store/FlowChatStore';
import type { TurnCompletionNotice } from '../../utils/turnCompletionNotice';
import './TurnCompletionNoticeItem.scss';

interface TurnCompletionNoticeItemProps {
  notice: TurnCompletionNotice;
}

const CONTINUABLE_REASONS = new Set(['budget_exceeded', 'max_rounds', 'max_steps_reached']);

function getNoticeIcon(tone: TurnCompletionNotice['tone']): React.ReactNode {
  switch (tone) {
    case 'error':
      return <Icon glyph={AlertCircle} size="md" />;
    case 'info':
      return <Icon name="info" size="md" />;
    case 'warning':
    default:
      return <Icon glyph={AlertTriangle} size="md" />;
  }
}

export const TurnCompletionNoticeItem: React.FC<TurnCompletionNoticeItemProps> = ({ notice }) => {
  const { t } = useI18n('flow-chat');
  const [continuing, setContinuing] = useState(false);
  const body = notice.bodyKey ? t(notice.bodyKey) : null;
  const canContinue = CONTINUABLE_REASONS.has(notice.reasonCode);

  const handleContinue = async () => {
    if (continuing) return;
    const sessionId = FlowChatStore.getInstance().getState().activeSessionId;
    if (!sessionId) return;
    setContinuing(true);
    try {
      await flowChatManager.sendMessage(
        t('turnCompletionNotice.continuePrompt', {
          defaultValue: '继续刚才未完成的任务，直接接着执行并给出结果。',
        }),
        sessionId,
      );
    } finally {
      setContinuing(false);
    }
  };

  return (
    <div data-openbitfun-component="turn-completion-notice" data-openbitfun-part="root" data-openbitfun-tone={notice.tone}
      className={[
        'turn-completion-notice',
        `turn-completion-notice--${notice.tone}`,
      ].join(' ')}
      role="note"
      aria-label={t(notice.titleKey)}
    >
      <div data-openbitfun-component="turn-completion-notice" data-openbitfun-part="icon" className="turn-completion-notice__icon" aria-hidden="true">
        {getNoticeIcon(notice.tone)}
      </div>
      <div data-openbitfun-component="turn-completion-notice" data-openbitfun-part="content" className="turn-completion-notice__content">
        <div data-openbitfun-component="turn-completion-notice" data-openbitfun-part="text" className="turn-completion-notice__text">
          <span data-openbitfun-component="turn-completion-notice" data-openbitfun-part="title" className="turn-completion-notice__title">{t(notice.titleKey)}</span>
          {body ? (
            <>
              <span className="turn-completion-notice__separator" aria-hidden="true">·</span>
              <span data-openbitfun-component="turn-completion-notice" data-openbitfun-part="body" className="turn-completion-notice__body">{body}</span>
            </>
          ) : null}
        </div>
        <span data-openbitfun-component="turn-completion-notice" data-openbitfun-part="reason" className="turn-completion-notice__reason">
          {canContinue && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              loading={continuing}
              className="turn-completion-notice__continue-btn"
              onClick={() => void handleContinue()}
            >
              <Play size={11} aria-hidden />
              <span>{t('turnCompletionNotice.continueAction', { defaultValue: '继续执行' })}</span>
            </Button>
          )}
          <code data-openbitfun-component="turn-completion-notice" data-openbitfun-part="reasonCode" className="turn-completion-notice__reason-code">{notice.reasonCode}</code>
        </span>
      </div>
    </div>
  );
};
