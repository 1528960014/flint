import React, { memo, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { flowChatStore } from '../store/FlowChatStore';
import { FlowChatState, Session } from '../types/flow-chat';
import { OverflowText, Tooltip, Icon } from '@openbitfun/ui';
import { i18nService } from '@/infrastructure/i18n';
import { resolveSessionTitle } from '../utils/sessionTitle';
import './CurrentSessionTitle.scss';

interface CurrentSessionTitleProps {
  onCreateSession?: () => void;
}

function selectActiveSessionTitle(state: FlowChatState, fallbackLabel: string): string {
  const activeSession: Session | undefined = state.activeSessionId
    ? state.sessions.get(state.activeSessionId)
    : undefined;
  if (!activeSession) {
    return fallbackLabel;
  }
  return resolveSessionTitle(activeSession, (key, options) => i18nService.t(key, options));
}

/**
 * Current session title component.
 * Renders the active session name in the header.
 */
const CurrentSessionTitle: React.FC<CurrentSessionTitleProps> = memo(({ onCreateSession }) => {
  const { t } = useTranslation('flow-chat');
  const noSessionLabel = t('session.noSession');
  const [title, setTitle] = useState<string>(() =>
    selectActiveSessionTitle(flowChatStore.getState(), noSessionLabel),
  );

  // Selector subscription avoids re-rendering the header on every streaming token chunk.
  useEffect(() => {
    const sync = (nextTitle: string) => setTitle(nextTitle);
    const unsubscribe = flowChatStore.subscribeSelector(
      (state) => selectActiveSessionTitle(state, noSessionLabel),
      sync,
    );
    setTitle(selectActiveSessionTitle(flowChatStore.getState(), noSessionLabel));
    return () => unsubscribe();
  }, [noSessionLabel]);

  const handleCreateSession = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onCreateSession) {
      onCreateSession();
    }
  };

  const newSessionLabel = t('session.newCode');

  return (
    <div data-openbitfun-component="current-session-title" data-openbitfun-part="root" className="openbitfun-current-session-title">
      <OverflowText data-openbitfun-component="current-session-title" data-openbitfun-part="title" className="openbitfun-current-session-title__text">{title}</OverflowText>
      <Tooltip content={newSessionLabel} placement="bottom">
        <button
          data-openbitfun-component="current-session-title"
          data-openbitfun-part="create"
          className="openbitfun-current-session-title__create-btn"
          onClick={handleCreateSession}
          aria-label={newSessionLabel}
        >
          <Icon name="plus" size="md" />
        </button>
      </Tooltip>
    </div>
  );
});

CurrentSessionTitle.displayName = 'CurrentSessionTitle';

export default CurrentSessionTitle;
export { CurrentSessionTitle };
