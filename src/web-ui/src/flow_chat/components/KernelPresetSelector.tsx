/**
 * Secondary Harness Preset selector for Flint Kernel sessions (Decision B1).
 *
 * Offers the six full-scenario core built-in modes (`standard`, `plan`, `research`, `review`,
 * `autopilot`, `freehand`) and workspace/user-global custom presets (`.flint/presets/*.json`).
 * Retired modes (`verify`, `swarm`, `code`, `debug`, `creator`) are remapped by
 * `resolveKernelPresetIdFromMode`. Once a session has conversation turns, the selector locks
 * to keep Prompt Cache and context clean; switching modes in an ongoing chat requires a new
 * session. The backend `flint_kernel_switch_preset` RPC stays available for non-UI hosts.
 */

import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  createOverlayPortal,
  Icon,
  Menu,
  MenuItem,
  MenuList,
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
  /** Active model ID or display name, used to show a gentle hint when pairing lightweight models with Freehand. */
  currentModelName?: string | null;
  /** Optional externally provided preset list (skips IPC fetch when supplied, useful in tests). */
  presets?: readonly HarnessPresetInfo[];
  disabled?: boolean;
  /**
   * Locks the selector while a turn is actively running to prevent mid-turn races.
   * Idle sessions (including ongoing chats) remain freely switchable.
   */
  locked?: boolean;
  /** True once the session has prior turns; surfaces a gentle cache-rebuild hint inside the menu. */
  hasHistory?: boolean;
  dropdownPlacement?: 'top' | 'bottom';
  /** Called after a preset is selected (and after IPC succeeds when `liveSwitch` is true). */
  onPresetSynced?: (presetId: string) => void;
  onPresetChange?: (presetId: string) => void | Promise<void>;
  /** When true and `sessionId` is present, invokes `flintKernelAPI.switchPreset` directly. */
  liveSwitch?: boolean;
}

const LIGHTWEIGHT_MODEL_PATTERN =
  /(?:^|[-_/\s])(mini|flash|haiku|nano|lite|small|tiny|3b|7b|8b|1\.5b)(?:$|[-_/\s.])/i;

export function isLightweightModelForFreehand(modelName?: string | null): boolean {
  const trimmed = modelName?.trim();
  if (!trimmed) return false;
  return LIGHTWEIGHT_MODEL_PATTERN.test(trimmed);
}

/**
 * 将 FlowChat 会话的 mode / agentType 字符串归一化为内置 Kernel Preset ID，
 * 与后端 `map_agent_type_to_preset` 语义对齐，避免 UI 选择器与会话状态漂移。
 * 已退役模式平滑映射：verify→autopilot；code/ptc/debug/swarm/orchestrate/orchestrator/creator→standard。
 */
export function resolveKernelPresetIdFromMode(mode?: string | null): string {
  const raw = mode?.trim().toLowerCase() ?? '';
  const stripped = raw.startsWith('kernel:')
    ? raw.slice('kernel:'.length).trim()
    : raw.startsWith('flint:')
      ? raw.slice('flint:'.length).trim()
      : raw;
  switch (stripped) {
    case '':
    case 'standard':
    case 'claw':
    case 'flint':
    case 'builtin':
    case 'kernel':
    case 'agentic':
    case 'chat':
      return 'standard';
    case 'plan':
    case 'architect':
      return 'plan';
    case 'research':
      return 'research';
    case 'review':
      return 'review';
    case 'autopilot':
    case 'goal':
    case 'verify':
      return 'autopilot';
    case 'freehand':
      return 'freehand';
    case 'code':
    case 'ptc':
    case 'debug':
    case 'swarm':
    case 'orchestrate':
    case 'orchestrator':
    case 'creator':
      return 'standard';
    default:
      return stripped;
  }
}

const FREEHAND_LIGHTWEIGHT_HINT = '轻量模型推荐用 Standard，Freehand 更适合旗舰推理模型';

type PresetGroupId = 'core' | 'readonly' | 'custom';

const PRESET_GROUP_ORDER: readonly { id: PresetGroupId; label: string }[] = [
  { id: 'core', label: '核心执行' },
  { id: 'readonly', label: '只读专精' },
  { id: 'custom', label: '自定义模式' },
];

const CORE_EXECUTION_PRESET_IDS = new Set(['standard', 'autopilot', 'freehand']);
const READONLY_SPECIALIST_PRESET_IDS = new Set(['plan', 'research', 'review']);

function getPresetGroupId(presetId: string): PresetGroupId {
  const lower = presetId.trim().toLowerCase();
  if (CORE_EXECUTION_PRESET_IDS.has(lower)) return 'core';
  if (READONLY_SPECIALIST_PRESET_IDS.has(lower)) return 'readonly';
  return 'custom';
}

export const KernelPresetSelector: React.FC<KernelPresetSelectorProps> = ({
  sessionId,
  workspacePath,
  currentPresetId = 'standard',
  currentModelName,
  presets: externalPresets,
  disabled = false,
  locked = false,
  hasHistory = false,
  dropdownPlacement = 'top',
  onPresetChange,
  onPresetSynced,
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
        if (!disposed && evt.sessionId === sessionId && evt.toPreset) {
          onPresetSynced?.(evt.toPreset);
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
  }, [sessionId, onPresetSynced]);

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

  const groupedPresets = useMemo(() => {
    const buckets: Record<PresetGroupId, HarnessPresetInfo[]> = {
      core: [],
      readonly: [],
      custom: [],
    };
    for (const preset of loadedPresets) {
      buckets[getPresetGroupId(preset.id)].push(preset);
    }
    return PRESET_GROUP_ORDER.map((group) => ({
      ...group,
      items: buckets[group.id],
    })).filter((group) => group.items.length > 0);
  }, [loadedPresets]);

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
        if (liveSwitch || !onPresetSynced) setActivePresetId(presetId);
        await onPresetChange?.(presetId);
      } finally {
        setSwitching(false);
      }
    },
    [activePresetId, liveSwitch, onPresetChange, onPresetSynced, sessionId],
  );

  const handleMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      triggerRef.current?.focus();
      setOpen(false);
      setKeyboardOpen(false);
    }
  }, []);

  const isLightweightModel = useMemo(
    () => isLightweightModelForFreehand(currentModelName),
    [currentModelName],
  );

  if (loadedPresets.length === 0) return null;

  const showFreehandModelHint = isLightweightModel && activePresetId === 'freehand';

  const displayName = activePreset?.name ?? activePresetId;
  const triggerTooltip = locked
    ? t('kernelPreset.lockedHint')
    : activePreset
      ? `${t('kernelPreset.title')}: ${activePreset.name} — ${activePreset.description}${
          showFreehandModelHint ? `（${FREEHAND_LIGHTWEIGHT_HINT}）` : ''
        }`
      : t('kernelPreset.title');

  return (
    <div
      ref={rootRef}
      className="openbitfun-kernel-preset-selector"
      data-openbitfun-component="acp-mode-selector"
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
          data-openbitfun-component="acp-mode-selector"
          data-openbitfun-part="trigger"
          data-openbitfun-state={open ? 'open' : undefined}
          data-preset-id={activePresetId}
          data-locked={locked ? 'true' : undefined}
          data-testid="chat-kernel-preset-selector-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-disabled={locked || undefined}
          title={locked ? t('kernelPreset.lockedHint') : undefined}
          disabled={disabled || locked || switching}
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
            data-openbitfun-component="acp-mode-selector"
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
            data-openbitfun-component="acp-mode-selector"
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
              data-openbitfun-component="acp-mode-selector"
              data-openbitfun-part="header"
            >
              <span>{t('kernelPreset.title')}</span>
              <span className="openbitfun-kernel-preset-selector__header-hint">
                {hasHistory ? t('kernelPreset.cacheResetHint') : t('kernelPreset.hotSwapHint')}
              </span>
            </div>
            {groupedPresets.map((group) => (
              <MenuList
                key={group.id}
                role="group"
                aria-label={group.label}
                className="openbitfun-kernel-preset-selector__group"
                data-openbitfun-component="acp-mode-selector"
                data-openbitfun-part="group"
                data-group-id={group.id}
              >
                <div
                  className="openbitfun-kernel-preset-selector__group-label"
                  data-testid="chat-kernel-preset-group-label"
                >
                  {group.label}
                </div>
                {group.items.map((preset) => {
                  const isSelected = preset.id === activePresetId;
                  const showOptionModelHint = isLightweightModel && preset.id === 'freehand';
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
                      data-openbitfun-component="acp-mode-selector"
                      data-openbitfun-part="option"
                      data-openbitfun-state={isSelected ? 'selected' : undefined}
                      title={
                        showOptionModelHint
                          ? `${preset.description}（${FREEHAND_LIGHTWEIGHT_HINT}）`
                          : preset.description
                      }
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
                        {showOptionModelHint ? (
                          <span
                            className="openbitfun-kernel-preset-selector__option-hint"
                            data-testid="chat-kernel-preset-freehand-model-hint"
                          >
                            {FREEHAND_LIGHTWEIGHT_HINT}
                          </span>
                        ) : null}
                      </span>
                    </MenuItem>
                  );
                })}
              </MenuList>
            ))}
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
