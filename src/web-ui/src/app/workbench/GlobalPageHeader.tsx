import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useI18n } from '@/infrastructure/i18n';
import { getSceneDef } from '../scenes/registry';
import type { SceneTabId } from '../components/SceneBar/types';

export interface GlobalPageHeaderProps {
  sceneId: SceneTabId;
  hasReturnTarget: boolean;
  returnHintTitle?: string;
  suspendedPaneCount?: number;
  onReturn: () => void;
}

/**
 * Clean L1 global-page topbar that replaces the L3 session tab strip whenever
 * a standalone global page (Sparks, Super Agent, Settings, Home, etc.) is open.
 */
export const GlobalPageHeader: React.FC<GlobalPageHeaderProps> = ({
  sceneId,
  hasReturnTarget,
  returnHintTitle,
  suspendedPaneCount = 0,
  onReturn,
}) => {
  const { t, currentLanguage } = useI18n('common');
  const isZh = currentLanguage?.toLowerCase().startsWith('zh');
  const sceneDef = getSceneDef(sceneId);
  const title = sceneDef?.labelKey ? t(sceneDef.labelKey) : (sceneDef?.label ?? sceneId);
  const SceneIcon = sceneDef?.Icon;

  const returnLabel = t('sceneBar.returnToSessions', { defaultValue: isZh ? '返回会话' : 'Back to sessions' });
  const returnTitleAttr = suspendedPaneCount > 1
    ? `${returnLabel} (${isZh ? `${suspendedPaneCount} 栏保活` : `${suspendedPaneCount} panes`})`
    : returnHintTitle
      ? `${returnLabel} · ${returnHintTitle}`
      : returnLabel;

  return (
    <div className="openbitfun-global-page-header" data-testid="workbench-global-page-header">
      {hasReturnTarget && (
        <>
          <button
            type="button"
            className="openbitfun-global-page-header__back"
            data-testid="workbench-return-button"
            title={returnTitleAttr}
            onClick={onReturn}
          >
            <ArrowLeft size={13} className="openbitfun-global-page-header__back-icon" aria-hidden="true" />
            <span className="openbitfun-global-page-header__back-label">{returnLabel}</span>
            {suspendedPaneCount > 1 ? (
              <span className="openbitfun-global-page-header__meta">
                {isZh ? `(${suspendedPaneCount} 栏保活)` : `(${suspendedPaneCount} panes)`}
              </span>
            ) : returnHintTitle ? (
              <span className="openbitfun-global-page-header__hint">· {returnHintTitle}</span>
            ) : null}
          </button>
          <span className="openbitfun-global-page-header__sep" aria-hidden="true" />
        </>
      )}
      <div className="openbitfun-global-page-header__identity" data-testid="workbench-global-page-title">
        {SceneIcon && (
          <span className="openbitfun-global-page-header__icon" aria-hidden="true">
            <SceneIcon size={14} />
          </span>
        )}
        <span className="openbitfun-global-page-header__title">{title}</span>
      </div>
    </div>
  );
};

export default GlobalPageHeader;
