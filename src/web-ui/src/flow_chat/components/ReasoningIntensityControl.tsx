import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Icon, MenuItem, OverflowText } from '@openbitfun/ui';
import { FlowChatCollapse } from '@openbitfun/ui/flow-chat';
import { useI18n } from '@/infrastructure/i18n';
import type { ReasoningPresetDescriptor } from '@/infrastructure/config/types';
import { reasoningSelectionLabel, reasoningSliderChoices, reasoningSliderValue, resolveReasoningPresetChoice } from './reasoningPresetPresentation';
import { usePrismSuite } from '@/features/prism-suite/usePrismSuite';
import { ReasoningEffortSlider } from './ReasoningEffortSlider';
import './ReasoningIntensityControl.scss';

interface ReasoningIntensityControlProps {
  presets: ReasoningPresetDescriptor[];
  selectedPreset?: ReasoningPresetDescriptor;
  allowDefaultReset?: boolean;
  requireConfirmation?: boolean;
  active?: boolean;
  disabled?: boolean;
  presentation?: 'compact' | 'settings-row';
  onSelect: (presetId: string | null) => boolean | Promise<boolean>;
}

const reasoningTransitionMs = 180;

export const ReasoningIntensityControl: React.FC<ReasoningIntensityControlProps> = ({
  presets,
  selectedPreset,
  allowDefaultReset = true,
  requireConfirmation,
  active = true,
  disabled = false,
  presentation = 'compact',
  onSelect,
}) => {
  const { t } = useI18n('flow-chat');
  const { effortCrystalActive } = usePrismSuite();
  const choicesId = useId();
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [focusRevision, setFocusRevision] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeRef = useRef(active);
  const restoreFocusRef = useRef(false);
  activeRef.current = active;

  const selectedChoice = resolveReasoningPresetChoice(selectedPreset, presets);
  const label = reasoningSelectionLabel(selectedChoice, t);
  const selectedValue = reasoningSliderValue(selectedChoice);
  const choices = reasoningSliderChoices(presets, allowDefaultReset, t);
  const locked = disabled || pending || !active;

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (active) return;
    restoreFocusRef.current = false;
    setExpanded(false);
  }, [active]);

  useLayoutEffect(() => {
    if (!active || locked) return;
    if (expanded) {
      sliderRef.current?.focus({ preventScroll: true });
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [active, expanded, focusRevision, locked]);

  const collapse = () => {
    restoreFocusRef.current = activeRef.current;
    setExpanded(false);
  };

  const select = async (value: string) => {
    const choice = choices.find(item => item.value === value);
    if (!expanded || locked || pendingRef.current || !choice) return;
    const keepExpanded = effortCrystalActive;
    if (!requireConfirmation && value === selectedValue && (choice.presetId ?? undefined) === selectedPreset?.id) {
      if (!keepExpanded) collapse();
      return;
    }
    pendingRef.current = true;
    setPending(true);
    try {
      if (await onSelect(choice.presetId) && mountedRef.current && !keepExpanded) collapse();
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPending(false);
        // Fast failures can batch both pending updates into one render.
        setFocusRevision(revision => revision + 1);
      }
    }
  };

  const handleChoiceKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      collapse();
    }
  };

  if (choices.length === 0) {
    return null;
  }

  return (
    <div
      className="openbitfun-reasoning-control"
      data-testid="chat-model-selector-intensity-control"
      data-openbitfun-component="model-selector"
      data-openbitfun-part="reasoningSlider"
      data-expanded={expanded ? 'true' : 'false'}
      data-presentation={presentation}
      data-reasoning-mode={selectedValue === 'auto' ? 'auto' : 'manual'}
      data-disabled={locked ? 'true' : undefined}
    >
      <div
        className="openbitfun-reasoning-control__value"
        data-openbitfun-component="model-selector"
        data-openbitfun-part="reasoningSliderValue"
      >
        <div
          className="openbitfun-reasoning-control__summary"
          aria-hidden={expanded}
          {...(expanded ? { inert: '' } : {})}
        >
          <MenuItem
            ref={triggerRef}
            className="openbitfun-reasoning-control__trigger"
            data-testid="chat-model-selector-settings-reasoning"
            aria-label={`${t('reasoningSelector.title')}: ${label}`}
            aria-expanded={expanded}
            aria-controls={choicesId}
            metadata={presentation === 'settings-row' ? <OverflowText>{label}</OverflowText> : undefined}
            shortcut={presentation === 'settings-row' ? <Icon name="chevron-right" size="sm" aria-hidden /> : undefined}
            disabled={locked || expanded || choices.length === 0}
            onClick={() => setExpanded(true)}
            onKeyDown={event => {
              if (event.key !== 'ArrowRight') return;
              event.preventDefault();
              event.stopPropagation();
              if (!locked && choices.length > 0) setExpanded(true);
            }}
          >
            {presentation === 'settings-row'
              ? t('modelSelector.home.effort') : <>{t('reasoningSelector.thinking')}{' · '}{label}</>}
          </MenuItem>
        </div>
        <FlowChatCollapse
          isOpen={expanded}
          durationMs={reasoningTransitionMs}
          className="openbitfun-reasoning-control__options"
          innerClassName="openbitfun-reasoning-control__options-content"
        >
          <div
            id={choicesId}
            className="openbitfun-reasoning-control__choices"
            data-testid="chat-model-selector-reasoning-options"
            data-openbitfun-component="model-selector"
            data-openbitfun-part="reasoningSliderInput"
            aria-busy={pending || undefined}
            onKeyDown={handleChoiceKeyDown}
          >
            <ReasoningEffortSlider
              options={choices}
              value={selectedValue}
              valueLabel={label}
              title={t('reasoningSelector.title')}
              disabled={locked || !expanded}
              sourceLabel={allowDefaultReset && presets.every(p => p.source === 'adapter_fallback') ? t('reasoningSelector.inferred') : undefined}
              crystal={effortCrystalActive}
              confirmHint={!effortCrystalActive ? t('reasoningSelector.confirmHint') : undefined}
              sliderRef={sliderRef}
              onSelect={value => { void select(value); }}
            />
          </div>
        </FlowChatCollapse>
      </div>
      {/* Keep existing appearance part IDs valid without rendering decorative layers. */}
      <span hidden aria-hidden="true">
        <span data-openbitfun-component="model-selector" data-openbitfun-part="reasoningSliderSky" />
        <span data-openbitfun-component="model-selector" data-openbitfun-part="reasoningSliderNebula" />
        <span data-openbitfun-component="model-selector" data-openbitfun-part="reasoningSliderAurora" />
      </span>
    </div>
  );
};
