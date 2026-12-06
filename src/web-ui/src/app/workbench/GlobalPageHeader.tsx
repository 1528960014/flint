import React from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { getSceneDef } from '../scenes/registry';
import type { SceneTabId } from '../components/SceneBar/types';

export interface GlobalPageHeaderProps {
  sceneId: SceneTabId;
  hasReturnTarget: boolean;
  returnHintTitle?: string;
  suspendedPaneCount?: number;
  isReturning?: boolean;
  onPrewarmReturn?: () => void;
  onReturn: () => void;
}

const GENERIC_SESSION_TITLE_PATTERN = /^(新会话|新对话|会话|对话|new\s+session|new\s+chat|session|untitled)$/i;

function resolveDisplayReturnHint(returnHintTitle?: string): string | undefined {
  const trimmed = returnHintTitle?.trim();
  if (!trimmed) return undefined;
  if (GENERIC_SESSION_TITLE_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Clean L1 global-page topbar that replaces the L3 session tab strip whenever
 * a standalone global page (Sparks, Super Agent, Settings, Home, etc.) is open.
 *
 * Hierarchy: quiet ghost return action on the left -> subtle chevron -> attached
 * active page identity anchored to the scene canvas beneath.
 */
export const GlobalPageHeader: React.FC<GlobalPageHeaderProps> = ({
  sceneId,
  hasReturnTarget,
  returnHintTitle,
  suspendedPaneCount = 0,
  isReturning = false,
  onPrewarmReturn,
  onReturn,
}) => {
  const { t, currentLanguage } = useI18n('common');
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');
  const sceneDef = getSceneDef(sceneId);
  const title = sceneDef?.labelKey ? t(sceneDef.labelKey) : (sceneDef?.label ?? sceneId);
  const SceneIcon = sceneDef?.Icon;

  const returnLabel = t('sceneBar.returnToSessions', { defaultValue: isZh ? '返回会话' : 'Back to sessions' });
  const displayHintTitle = resolveDisplayReturnHint(returnHintTitle);
  const returnTitleAttr = suspendedPaneCount > 1
    ? `${returnLabel} (${isZh ? `${suspendedPaneCount} 栏保活` : `${suspendedPaneCount} panes`})`
    : displayHintTitle
      ? `${returnLabel} · ${displayHintTitle}`
      : returnLabel;

  return (
    <div
      className="openbitfun-global-page-header"
      data-testid="workbench-global-page-header"
      data-scene-id={sceneId}
    >
      {hasReturnTarget && (
        <>
          <button
            type="button"
            className="openbitfun-global-page-header__back"
            data-testid="workbench-return-button"
            data-returning={isReturning ? 'true' : undefined}
            aria-busy={isReturning || undefined}
            title={returnTitleAttr}
            onMouseEnter={onPrewarmReturn}
            onFocus={onPrewarmReturn}
            onClick={onReturn}
          >
            <ArrowLeft size={13} strokeWidth={2} className="openbitfun-global-page-header__back-icon" aria-hidden="true" />
            <span className="openbitfun-global-page-header__back-label">{returnLabel}</span>
            {suspendedPaneCount > 1 ? (
              <span className="openbitfun-global-page-header__meta">
                {isZh ? `${suspendedPaneCount} 栏` : `${suspendedPaneCount} panes`}
              </span>
            ) : displayHintTitle ? (
              <span className="openbitfun-global-page-header__hint">{displayHintTitle}</span>
            ) : null}
          </button>
          <ChevronRight
            size={12}
            strokeWidth={1.8}
            className="openbitfun-global-page-header__sep"
            aria-hidden="true"
          />
        </>
      )}
      <div className="openbitfun-global-page-header__identity" data-testid="workbench-global-page-title">
        {SceneIcon && (
          <span className="openbitfun-global-page-header__icon" aria-hidden="true">
            <SceneIcon size={13} />
          </span>
        )}
        <span className="openbitfun-global-page-header__title">{title}</span>
      </div>
    </div>
  );
};

export default GlobalPageHeader;
