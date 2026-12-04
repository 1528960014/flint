import { ArrowUp as LucideArrowUp } from 'lucide-react';
/**
 * Scroll-to-current-turn-header button.
 * Shows at the top of the message list when the current turn's user message
 * has scrolled out of view above the viewport.
 */

import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button, IconButton, Tooltip } from '@openbitfun/ui';
import './ScrollToTurnHeaderButton.scss';

interface ScrollToTurnHeaderButtonProps {
  visible: boolean;
  onClick: () => void;
  turnLabel?: string;
  /** The visible Turn's user prompt, shown as a single-line sticky label. */
  prompt?: string;
  className?: string;
}

export const ScrollToTurnHeaderButton: React.FC<ScrollToTurnHeaderButtonProps> = ({
  visible,
  onClick,
  turnLabel,
  prompt,
  className = ''
}) => {
  const { t } = useTranslation('flow-chat');
  const promptText = prompt?.replace(/\s+/g, ' ').trim();
  const accessibleLabel = turnLabel || t('scroll.toCurrentTurn');

  return (
    <div data-openbitfun-product-component="scroll-to-turn-header-button" data-openbitfun-product-part="root" data-openbitfun-state={visible ? 'visible' : ''}
      className={`scroll-to-turn-header-trigger ${visible ? 'scroll-to-turn-header-trigger--visible' : ''} ${className}`}
      aria-hidden={!visible}
    >
      <div data-openbitfun-product-component="scroll-to-turn-header-button" data-openbitfun-product-part="gradient" className="scroll-to-turn-header-trigger__gradient" />
      <div data-openbitfun-product-component="scroll-to-turn-header-button" data-openbitfun-product-part="content" className="scroll-to-turn-header-trigger__content">
        {promptText ? (
          <Tooltip content={promptText}>
            <Button
              data-openbitfun-product-component="scroll-to-turn-header-button"
              data-openbitfun-product-part="button"
              className="scroll-to-turn-header-trigger__prompt"
              labelBehavior="overflow"
              leadingIcon={<LucideArrowUp width="14" height="14" aria-hidden="true" />}
              onClick={onClick}
              aria-label={`${accessibleLabel}: ${promptText}`}
              tabIndex={visible ? 0 : -1}
              title={promptText}
              variant="secondary"
              size="xs"
            >
              {promptText}
            </Button>
          </Tooltip>
        ) : (
          <Tooltip content={accessibleLabel}>
            <IconButton
              data-openbitfun-product-component="scroll-to-turn-header-button"
              data-openbitfun-product-part="button"
              className="scroll-to-turn-header-trigger__btn"
              onClick={onClick}
              aria-label={accessibleLabel}
              tabIndex={visible ? 0 : -1}
              icon={<LucideArrowUp width="16" height="16" aria-hidden="true" />}
            />
          </Tooltip>
        )}
      </div>
    </div>
  );
};

ScrollToTurnHeaderButton.displayName = 'ScrollToTurnHeaderButton';
