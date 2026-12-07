/**
 * Secondary Harness Preset selector for Flint Kernel sessions (Decision B1).
 *
 * Allows mid-session reversible hot-swapping across built-in presets
 * (`standard`, `freehand`, `code`, `verify`, `research`, `creator`) and
 * workspace/user-global custom presets (`.flint/presets/*.json`) without
 * restarting the underlying `flint-kernel` session.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createOverlayPortal,
  Icon,
  Menu,
  MenuItem,
  OverflowText,
  subscribeOverlayInteraction,
  Tooltip,
} from '@openbitfun/ui';
import { RetainedMountBoundary } from '@/shared/presence';
import { getAppearanceOverlayHost } from '@/infrastructure/appearance/runtime/AppearanceOverlayHost';
import {
  BUILTIN_KERNEL_PRESETS,
  flintKernelAPI,
  type HarnessPresetInfo,
} from '@/infrastructure/api/service-api/FlintKernelAPI';
import { getModelSelectorDropdownLayout } from './modelSelectorDropdownPosition';
import './KernelPresetSelector.scss';

export interface KernelPresetSelectorProps {
  /** Active session ID when a live `flint-kernel` session exists (enables hot-swap IPC). */
  sessionId?: string | null;
  /** Current workspace directory used to discover custom `.flint/presets/*.json` entries. */
  workspacePath?: string | null;
  /** Controlled active preset ID (defaults to `'standard'`). */
  currentPresetId?: string;
  /** Optional externally provided preset list (skips IPC fetch when supplied, useful in tests). */
  presets?: readonly HarnessPresetInfo[];
  disabled?: boolean;
  dropdownPlacement?: 'top' | 'bottom';
  /** Called after a preset is selected (and after IPC succeeds when `liveSwitch` is true). */
  onPresetChange?: (presetId: string) => void | Promise<void>;
  /** When true and `sessionId` is present, invokes `flintKernelAPI.switchPreset` directly. */
  liveSwitch?: boolean;
}

export const KernelPresetSelector: React.FC<KernelPresetSelectorProps> = ({
  sessionId,
  workspacePath,
  currentPresetId = 'standard',
  presets: externalPresets,
  disabled = false,
  dropdownPlacement = 'top',
  onPresetChange,
  liveSwitch = true,
}) => {
  const { t } = useTranslation('flow-chat');
  const [open, setOpen] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [activePresetId, setActivePresetId] = useState(currentPresetId);
  const [loadedPresets, setLoadedPresets] = useState<readonly HarnessPresetInfo[]>(
    externalPresets ?? BUILTIN_KERNEL_PRESETS,
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({
    position: 'fixed',
    visibility: 'hidden',
  });
  const [resolvedPlacement, setResolvedPlacement] = useState(dropdownPlacement);

  useEffect(() => {
    setActivePresetId(currentPresetId);
  }, [currentPresetId]);

  useEffect(() => {
    if (externalPresets) {
      setLoadedPresets(externalPresets);
    }
  }, [externalPresets]);

  // Refresh live preset catalog (including workspace custom `.flint/presets/*.json`) on open.
  useEffect(() => {
    if (!open || externalPresets) return;
    let cancelled = false;
    flintKernelAPI
      .listPresets(workspacePath ?? undefined)
      .then((list) => {
        if (!cancelled && Array.isArray(list) && list.length > 0) {
          setLoadedPresets(list);
        }
      })
      .catch(() => {
        // Keep built-in fallback list when host does not expose kernel IPC (e.g. web preview/tests).
      });
    return () => {
      cancelled = true;
    };
  }, [open, externalPresets, workspacePath]);

  // Stay synced when backend emits `flint-kernel://mode-switched`.
  useEffect(() => {
    if (!sessionId) return;
    let unlisten: (() => void) | null = null;
    let disposed = false;
    flintKernelAPI
      .onModeSwitched((evt) => {
        if (evt.sessionId === sessionId && evt.toPreset) {
          setActivePresetId(evt.toPreset);
        }
      })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [sessionId]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !menuRef.current?.contains(target)) {
        setOpen(false);
        setKeyboardOpen(false);
      }
    };
    const removeListener = subscribeOverlayInteraction(menuRef, 'mousedown', handlePointerDown);
    return () => removeListener?.();
  }, [open]);

  useEffect(() => {
    if (!open || !rootRef.current) return;
    const updatePosition = () => {
      if (!rootRef.current || !menuRef.current) return;
      const layout = getModelSelectorDropdownLayout(
        rootRef.current.getBoundingClientRect(),
        menuRef.current.getBoundingClientRect(),
        dropdownPlacement,
        { width: window.innerWidth, height: window.innerHeight },
      );
      setMenuStyle(layout.style);
      setResolvedPlacement(layout.placement);
    };
    updatePosition();
    const observer = new ResizeObserver(updatePosition);
    if (menuRef.current) observer.observe(menuRef.current);
    window.addEventListener('scroll', updatePosition, true);
    window.addEventListener('resize', updatePosition);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', updatePosition, true);
      window.removeEventListener('resize', updatePosition);
    };
  }, [dropdownPlacement, open, loadedPresets.length]);

  const activePreset = useMemo(
    () => loadedPresets.find((p) => p.id === activePresetId) ?? loadedPresets[0],
    [loadedPresets, activePresetId],
  );

  const handleSelect = useCallback(
    async (presetId: string) => {
      if (menuRef.current?.contains(document.activeElement)) {
        triggerRef.current?.focus();
      }
      setOpen(false);
      setKeyboardOpen(false);
      if (presetId === activePresetId) return;

      setSwitching(true);
      try {
        if (liveSwitch && sessionId) {
          try {
            await flintKernelAPI.switchPreset({ sessionId, presetId });
          } catch {
            // Session may not yet be opened in DesktopKernelManager (draft or legacy session);
            // still propagate local selection to caller so next turn opens with this preset.
          }
        }
        setActivePresetId(presetId);
        await onPresetChange?.(presetId);
      } finally {
        setSwitching(false);
      }
    },
    [activePresetId, liveSwitch, onPresetChange, sessionId],
  );

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      triggerRef.current?.focus();
      setOpen(false);
      setKeyboardOpen(false);
    }
  }, []);

  if (loadedPresets.length === 0) return null;

  const displayName = activePreset?.name ?? activePresetId;
  const triggerTooltip = activePreset
    ? `${t('kernelPreset.title')}: ${activePreset.name} — ${activePreset.description}`
    : t('kernelPreset.title');

  return (
    <div
      ref={rootRef}
      className="openbitfun-kernel-preset-selector"
      data-openbitfun-component="kernel-preset-selector"
      data-openbitfun-part="root"
      data-openbitfun-state={open ? 'open' : undefined}
    >
      <Tooltip content={triggerTooltip} disabled={open}>
        <button
          data-overflow-trigger
          ref={triggerRef}
          type="button"
          className={`openbitfun-kernel-preset-selector__trigger${
            open ? ' openbitfun-kernel-preset-selector__trigger--open' : ''
          }`}
          data-openbitfun-component="kernel-preset-selector"
          data-openbitfun-part="trigger"
          data-openbitfun-state={open ? 'open' : undefined}
          data-preset-id={activePresetId}
          data-testid="chat-kernel-preset-selector-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          disabled={disabled || switching}
          onClick={(event) => {
            const nextOpen = !open;
            if (nextOpen) {
              setKeyboardOpen(event.detail === 0);
            } else if (event.detail !== 0) {
              setKeyboardOpen(false);
            }
            setOpen(nextOpen);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setKeyboardOpen(true);
              setOpen(true);
            } else if (event.key === 'Escape' && open) {
              event.preventDefault();
              setOpen(false);
            }
          }}
        >
          <OverflowText
            className="openbitfun-kernel-preset-selector__label"
            data-openbitfun-component="kernel-preset-selector"
            data-openbitfun-part="label"
          >
            {displayName}
          </OverflowText>
          {activePreset?.readonly ? (
            <span
              className="openbitfun-kernel-preset-selector__readonly-dot"
              aria-label={t('kernelPreset.readonlyBadge')}
            />
          ) : null}
          <Icon name="chevron-down" size="xs" aria-hidden="true" />
        </button>
      </Tooltip>

      <RetainedMountBoundary present={open}>
        {createOverlayPortal(
          <Menu
            id={menuId}
            ref={menuRef}
            autoFocusFirstItem={keyboardOpen}
            className="openbitfun-kernel-preset-selector__menu"
            data-openbitfun-component="kernel-preset-selector"
            data-openbitfun-part="menu"
            data-openbitfun-native-webview-occlusion
            data-placement={resolvedPlacement}
            data-open={open ? 'true' : 'false'}
            data-keyboard-open={keyboardOpen ? 'true' : 'false'}
            style={menuStyle}
            aria-hidden={!open}
            {...(!open ? { inert: '' } : {})}
            aria-label={t('kernelPreset.title')}
            data-testid="chat-kernel-preset-selector-menu"
            onKeyDown={handleMenuKeyDown}
          >
            <div
              className="openbitfun-kernel-preset-selector__header"
              data-openbitfun-component="kernel-preset-selector"
              data-openbitfun-part="header"
            >
              <span>{t('kernelPreset.title')}</span>
              <span className="openbitfun-kernel-preset-selector__header-hint">
                {t('kernelPreset.hotSwapHint')}
              </span>
            </div>
            {loadedPresets.map((preset) => {
              const isSelected = preset.id === activePresetId;
              return (
                <MenuItem
                  type="button"
                  role="menuitemradio"
                  checked={isSelected}
                  key={preset.id}
                  data-testid="chat-kernel-preset-option"
                  data-preset-id={preset.id}
                  data-selected={isSelected ? 'true' : 'false'}
                  disabled={switching}
                  className="openbitfun-kernel-preset-selector__option-row"
                  data-openbitfun-component="kernel-preset-selector"
                  data-openbitfun-part="option"
                  data-openbitfun-state={isSelected ? 'selected' : undefined}
                  title={preset.description}
                  onClick={() => void handleSelect(preset.id)}
                  shortcut={
                    isSelected ? <Icon name="check-line" size="sm" aria-hidden="true" /> : undefined
                  }
                >
                  <span className="openbitfun-kernel-preset-selector__option-content">
                    <span className="openbitfun-kernel-preset-selector__option-title-row">
                      <strong>{preset.name}</strong>
                      {preset.readonly ? (
                        <span className="openbitfun-kernel-preset-selector__tag">
                          {t('kernelPreset.readonlyBadge')}
                        </span>
                      ) : null}
                    </span>
                    <span className="openbitfun-kernel-preset-selector__option-desc">
                      {preset.description}
                    </span>
                  </span>
                </MenuItem>
              );
            })}
          </Menu>,
          getAppearanceOverlayHost(),
          null,
          { open, ownerRef: triggerRef },
        )}
      </RetainedMountBoundary>
    </div>
  );
};

export default KernelPresetSelector;
