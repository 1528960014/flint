import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Card, Icon, OverflowText, Portal, Tooltip } from '@openbitfun/ui';
import { useI18n } from '@/infrastructure/i18n';
import { RetainedMountBoundary } from '@/shared/presence';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import type { ReasoningCatalogProjection } from '@/infrastructure/config/types';
import { usePrismSuite } from '@/features/prism-suite/usePrismSuite';
import { getModelSelectorDropdownLayout } from './modelSelectorDropdownPosition';
import {
  presetDisplayLabel, reasoningSelectionLabel, reasoningSliderChoices, reasoningSliderValue,
  resolveReasoningPresetChoice,
} from './reasoningPresetPresentation';
import { ReasoningEffortSlider } from './ReasoningEffortSlider';
import './ReasoningPresetSelector.scss';

interface ReasoningPresetSelectorProps {
  projection?: ReasoningCatalogProjection | null;
  selectedPreset?: string | null;
  allowDefaultReset?: boolean;
  disabled?: boolean;
  loading?: boolean;
  triggerPresentation?: 'meter' | 'label';
  dropdownPlacement?: 'top' | 'bottom';
  modelMenuOpen?: boolean;
  onRequestOpen?: () => void;
  onSelect: (presetId: string | null) => void | Promise<boolean | void>;
}

export const ReasoningPresetSelector: React.FC<ReasoningPresetSelectorProps> = ({
  projection, selectedPreset, allowDefaultReset = true, disabled, loading,
  triggerPresentation = 'meter', dropdownPlacement = 'top', modelMenuOpen, onRequestOpen, onSelect,
}) => {
  const { t } = useI18n('flow-chat');
  const { effortCrystalActive } = usePrismSuite();
  const [expanded, setExpanded] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const sliderRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({ position: 'fixed', visibility: 'hidden' });
  const [resolvedPlacement, setResolvedPlacement] = useState(dropdownPlacement);

  const presets = useMemo(
    () => (projection?.status === 'known' ? projection.presets ?? [] : []), [projection],
  );
  const choices = reasoningSliderChoices(presets, allowDefaultReset, t);
  const selected = resolveReasoningPresetChoice(presets.find(preset => preset.id === selectedPreset), presets);
  const statusLabel = reasoningSelectionLabel(selected, t);
  const showLabel = triggerPresentation === 'label' || Boolean(selected);
  const defaultPreset = resolveReasoningPresetChoice(presets.find(preset => preset.id === projection?.default_preset), presets);
  const tooltip = selected
    ? t('reasoningSelector.current', { preset: statusLabel })
    : t('reasoningSelector.currentAuto', {
        preset: defaultPreset ? presetDisplayLabel(defaultPreset, t) : t('reasoningSelector.modelDefault'),
      });
  const open = expanded && !modelMenuOpen && presets.length > 0;
  const locked = disabled || loading || pending;
  useEffect(() => {
    if (modelMenuOpen || !presets.length) setExpanded(false);
  }, [modelMenuOpen, presets.length]);

  useLayoutEffect(() => {
    if (!open) return;
    const updatePosition = () => {
      const menu = menuRef.current;
      if (!triggerRef.current || !menu) return;
      // Opening transforms scale the painted rect, not the final layout box.
      const layout = getModelSelectorDropdownLayout(
        triggerRef.current.getBoundingClientRect(), { width: menu.offsetWidth, height: menu.scrollHeight },
        dropdownPlacement, { width: window.innerWidth, height: window.innerHeight },
      );
      setMenuStyle({
        ...layout.style,
        overflowY: menu.scrollHeight > Number.parseFloat(layout.style.maxHeight) ? 'auto' : undefined,
      });
      setResolvedPlacement(layout.placement);
    };
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    if (triggerRef.current) observer.observe(triggerRef.current);
    if (menuRef.current) observer.observe(menuRef.current);
    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
    };
  }, [dropdownPlacement, open]);

  useLayoutEffect(() => {
    if (open && menuStyle.visibility === 'visible') sliderRef.current?.focus({ preventScroll: true });
  }, [open, menuStyle.visibility]);

  function requestOpen(keyboard: boolean) {
    if (locked) return;
    onRequestOpen?.();
    setKeyboardOpen(keyboard);
    setExpanded(true);
  }

  async function select(value: string) {
    const choice = choices.find(item => item.value === value);
    if (!open || locked || pendingRef.current || !choice || choice.presetId === (selectedPreset ?? null)) return;
    pendingRef.current = true;
    setPending(true);
    try {
      await onSelect(choice.presetId);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }

  if (!presets.length) return null;
  return (
    <div
      className="openbitfun-reasoning-preset-selector"
      data-openbitfun-component="reasoning-preset-selector"
      data-openbitfun-part="root"
      data-openbitfun-state={open ? 'open' : undefined}
      data-openbitfun-presentation={showLabel ? 'label' : 'meter'}
    >
      <Tooltip content={tooltip} disabled={open}>
        <button data-overflow-trigger
          ref={triggerRef}
          type="button"
          className="openbitfun-reasoning-preset-selector__trigger"
          data-openbitfun-component="reasoning-preset-selector"
          data-openbitfun-part="trigger"
          data-openbitfun-state={open ? 'open' : undefined}
          data-testid="chat-reasoning-preset-selector-btn"
          aria-label={tooltip}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={locked}
          onClick={event => open ? setExpanded(false) : requestOpen(event.detail === 0)}
          onKeyDown={event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              requestOpen(true);
            }
          }}
        >
          {showLabel ? (
            <OverflowText className="openbitfun-reasoning-preset-selector__trigger-label">{statusLabel}</OverflowText>
          ) : (
            <Icon name="reasoning-auto" size="xs" />
          )}
        </button>
      </Tooltip>

      <RetainedMountBoundary present={open}>
        <Portal
          target={getAppearanceOverlayHost}
          open={open}
          ownerRef={triggerRef}
          surfaceRef={menuRef}
          dismissOnPointerOutside
          onDismiss={reason => {
            if (reason === 'escape-key') triggerRef.current?.focus({ preventScroll: true });
            setExpanded(false);
          }}
        >
          <div
            ref={menuRef}
            role="dialog"
            id={menuId}
            className="openbitfun-reasoning-preset-selector__menu"
            data-openbitfun-component="reasoning-preset-selector"
            data-openbitfun-part="menu"
            data-placement={resolvedPlacement}
            data-open={open}
            data-keyboard-open={keyboardOpen}
            style={menuStyle}
            aria-hidden={!open}
            {...(!open ? { inert: '' } : {})}
            aria-busy={pending || loading || undefined}
            aria-label={t('reasoningSelector.title')}
            data-testid="chat-reasoning-preset-selector-menu"
          >
            <Card appearance="raised" radius="lg">
              <ReasoningEffortSlider
                options={choices}
                value={reasoningSliderValue(selected)}
                valueLabel={statusLabel}
                title={t('reasoningSelector.title')}
                disabled={locked || !open}
                crystal={effortCrystalActive}
                sliderRef={sliderRef}
                onSelect={value => { void select(value); }}
              />
            </Card>
          </div>
        </Portal>
      </RetainedMountBoundary>
    </div>
  );
};

export default ReasoningPresetSelector;
