import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useWindowResizeLayout } from '@/app/layout/windowResizeScheduler';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  PRISM_HABITAT_LABELS,
  PRISM_HABITAT_MODES,
  type PrismHabitatMode,
} from '@/infrastructure/appearance/flint/prismPreferences';
import { usePrismSuite } from './usePrismSuite';
import { loadDualMascotCore } from './vendorLoader';
import './PrismMascotRig.scss';

export interface PrismMascotRigProps {
  busy?: boolean;
}

type ConcreteHabitatMode = Exclude<PrismHabitatMode, 'auto'>;

const CONCRETE_HABITAT_MODES: readonly ConcreteHabitatMode[] = Object.freeze(
  PRISM_HABITAT_MODES.filter((mode): mode is ConcreteHabitatMode => mode !== 'auto'),
);

const HABITAT_BADGE_HIDE_MS = 1800;

function isConcreteHabitatMode(mode: unknown): mode is ConcreteHabitatMode {
  return typeof mode === 'string' && (CONCRETE_HABITAT_MODES as readonly string[]).includes(mode);
}

/**
 * Computes the next corner habitat prop mode on click:
 * - Starting from `auto`, jumps directly to the prop *after* the currently rendered one so the very first click
 *   always produces an immediate visual change, and remembers the starting prop as `cycleOrigin`.
 * - Subsequent clicks walk through all 11 concrete props (including pinning `cycleOrigin`) and then wrap back to `auto`.
 * - Starting from an already-pinned prop (e.g. after reload), advances in list order and wraps to `auto` after the last prop.
 */
export function resolveNextHabitatMode(
  currentMode: PrismHabitatMode,
  activeRenderedMode: string | undefined,
  cycleOrigin: ConcreteHabitatMode | null,
): { nextMode: PrismHabitatMode; nextOrigin: ConcreteHabitatMode | null } {
  if (currentMode === 'auto') {
    const origin: ConcreteHabitatMode = isConcreteHabitatMode(activeRenderedMode)
      ? activeRenderedMode
      : CONCRETE_HABITAT_MODES[CONCRETE_HABITAT_MODES.length - 1];
    const originIdx = CONCRETE_HABITAT_MODES.indexOf(origin);
    const nextMode = CONCRETE_HABITAT_MODES[(originIdx + 1) % CONCRETE_HABITAT_MODES.length];
    return { nextMode, nextOrigin: origin };
  }

  const currentIdx = CONCRETE_HABITAT_MODES.indexOf(currentMode);
  if (currentIdx < 0) {
    return { nextMode: 'auto', nextOrigin: null };
  }

  if (cycleOrigin !== null) {
    if (currentMode === cycleOrigin) {
      return { nextMode: 'auto', nextOrigin: null };
    }
    const nextMode = CONCRETE_HABITAT_MODES[(currentIdx + 1) % CONCRETE_HABITAT_MODES.length];
    return { nextMode, nextOrigin: cycleOrigin };
  }

  if (currentIdx === CONCRETE_HABITAT_MODES.length - 1) {
    return { nextMode: 'auto', nextOrigin: null };
  }
  return { nextMode: CONCRETE_HABITAT_MODES[currentIdx + 1], nextOrigin: null };
}

function getHabitatLabel(mode: string | undefined): string {
  if (mode && Object.prototype.hasOwnProperty.call(PRISM_HABITAT_LABELS, mode)) {
    return PRISM_HABITAT_LABELS[mode as PrismHabitatMode];
  }
  return PRISM_HABITAT_LABELS.auto;
}

/**
 * 1:1 Obsidian Prism Dual Mascot Rig (Ch10) powered by vendored:
 * - `dual-mascot-rig.js`
 * - `clawd-mascot/tavern-atlas-data.js`
 * - `clawd-mascot/octopath-stage-webgl.js`
 *
 * Includes full pixel crab + purple cat + 5-layer mini stack + rainbow aurora + 11 day/night habitat props.
 * Strictly gated to Prism Optical themes; zero render and full teardown on default themes.
 */
export const PrismMascotRig: React.FC<PrismMascotRigProps> = ({ busy = false }) => {
  const { mascotActive, isDarkMode, prefs, updatePreferences } = usePrismSuite();
  const habitatMode = prefs.habitatMode;
  const resizeSuspended = useWindowResizeLayout(state => state.measurementSuspended);
  const stageRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<any>(null);
  const isVisibleRef = useRef(true);
  const windowFocusedRef = useRef(
    typeof document === 'undefined' || typeof document.hasFocus !== 'function'
      ? true
      : document.hasFocus(),
  );
  const pageVisibleRef = useRef(
    typeof document === 'undefined' ? true : !document.hidden,
  );
  const resizeSuspendedRef = useRef(resizeSuspended);
  resizeSuspendedRef.current = resizeSuspended;
  const busyRef = useRef(busy);
  const habitatModeRef = useRef<PrismHabitatMode>(habitatMode);
  habitatModeRef.current = habitatMode;
  const cycleOriginRef = useRef<ConcreteHabitatMode | null>(null);
  const badgeTimerRef = useRef<number | null>(null);

  const [activeHabitatProp, setActiveHabitatProp] = useState<string>(
    habitatMode === 'auto' ? '' : habitatMode,
  );
  const [habitatBadge, setHabitatBadge] = useState<string | null>(null);

  const activeHabitatPropRef = useRef(activeHabitatProp);
  activeHabitatPropRef.current = activeHabitatProp;

  const readLiveHabitatProp = useCallback((): string => {
    try {
      const fromDebug = rigRef.current?.getDebugState?.()?.habitat?.mode;
      if (typeof fromDebug === 'string' && fromDebug) return fromDebug;
    } catch {
      // Fall through to DOM attribute lookup.
    }
    const fromDom = stageRef.current
      ?.querySelector<HTMLElement>('.ag-v2-habitat-prop')
      ?.getAttribute('data-habitat-mode');
    return fromDom || activeHabitatPropRef.current;
  }, []);

  const showHabitatBadge = (text: string) => {
    setHabitatBadge(text);
    if (typeof window === 'undefined') return;
    if (badgeTimerRef.current !== null) {
      window.clearTimeout(badgeTimerRef.current);
    }
    badgeTimerRef.current = window.setTimeout(() => {
      badgeTimerRef.current = null;
      setHabitatBadge(null);
    }, HABITAT_BADGE_HIDE_MS);
  };

  const applyHabitatModeToRig = useCallback((mode: PrismHabitatMode): string => {
    const rig = rigRef.current;
    if (!rig) return mode === 'auto' ? readLiveHabitatProp() : mode;
    try {
      const rendered = rig.setHabitatPreview?.(mode);
      const resolved = (typeof rendered === 'string' && rendered) || readLiveHabitatProp();
      setActiveHabitatProp(resolved);
      return resolved;
    } catch {
      return readLiveHabitatProp();
    }
  }, [readLiveHabitatProp]);

  const syncRigRunState = () => {
    const rig = rigRef.current;
    if (!rig) return;
    const stageEl = stageRef.current;
    const effectivelyHidden =
      !stageEl
      || (typeof window !== 'undefined' && window.getComputedStyle(stageEl).visibility === 'hidden');
    try {
      if (
        !effectivelyHidden
        && isVisibleRef.current
        && windowFocusedRef.current
        && pageVisibleRef.current
        && !resizeSuspendedRef.current
      ) {
        rig.resume?.();
      } else {
        rig.park?.(true);
      }
    } catch {
      // Ignore transient rig park/resume errors.
    }
  };

  const buildState = (isBusy: boolean) => ({
    camp: 'gemini',
    mascot: 'r:c1,k1+m',
    streaming: isBusy,
    streamTier: isBusy ? 3 : 2,
    hasError: false,
    yieldMode: 'none',
    leapOffsetY: 0,
    popoverRightWidth: 0,
    leftReserveWidth: 16,
    rightReserveWidth: 16,
    miniPileEnabled: true,
    orchestrator: false,
    reducedMotion: typeof window !== 'undefined'
      && (window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false),
  });

  useEffect(() => {
    if (!mascotActive) return undefined;
    const stageEl = stageRef.current;
    if (!stageEl) return undefined;

    let cancelled = false;
    isVisibleRef.current = true;
    let observer: IntersectionObserver | null = null;

    const syncVisibility = (visible: boolean) => {
      isVisibleRef.current = visible;
      syncRigRunState();
    };
    const onWindowBlur = () => {
      windowFocusedRef.current = false;
      syncRigRunState();
    };
    const onWindowFocus = () => {
      windowFocusedRef.current = true;
      syncRigRunState();
    };
    const onVisibilityChange = () => {
      pageVisibleRef.current = !document.hidden;
      syncRigRunState();
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('focus', onWindowFocus);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    // IntersectionObserver does not fire when an ancestor SceneViewport or
    // KeepAlive slot hides via `visibility: hidden`; re-check when active tab changes.
    const unsubScene = useSceneStore.subscribe((state, prev) => {
      if (state.activeTabId !== prev.activeTabId) {
        requestAnimationFrame(() => syncRigRunState());
      }
    });

    if (typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        entries => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          syncVisibility(entry.isIntersecting);
        },
        { threshold: 0 },
      );
      observer.observe(stageEl);
    }

    void loadDualMascotCore().then(mod => {
      if (cancelled || !stageRef.current || !mod?.mountDualMascotStage) return;
      try {
        rigRef.current = mod.mountDualMascotStage(stageRef.current, buildState(busyRef.current));
        applyHabitatModeToRig(habitatModeRef.current);
        syncRigRunState();
      } catch {
        rigRef.current = null;
      }
    }).catch(() => undefined);

    return () => {
      cancelled = true;
      observer?.disconnect();
      unsubScene();
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('focus', onWindowFocus);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (badgeTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(badgeTimerRef.current);
        badgeTimerRef.current = null;
      }
      try {
        (rigRef.current?.dispose || rigRef.current?.destroy)?.call(rigRef.current);
      } catch {
        // Ignore cleanup errors.
      }
      rigRef.current = null;
      if (stageEl) stageEl.textContent = '';
    };
  }, [mascotActive, applyHabitatModeToRig]);

  useEffect(() => {
    if (!mascotActive) return;
    syncRigRunState();
  }, [mascotActive, resizeSuspended]);

  useEffect(() => {
    busyRef.current = busy;
    if (!mascotActive || !rigRef.current) return;
    try {
      rigRef.current.setState?.(buildState(busy));
    } catch {
      // Ignore transient state sync errors.
    }
  }, [busy, isDarkMode, mascotActive]);

  useEffect(() => {
    if (!mascotActive) return;
    if (habitatMode === 'auto') {
      cycleOriginRef.current = null;
    }
    if (rigRef.current) {
      applyHabitatModeToRig(habitatMode);
    } else if (habitatMode !== 'auto') {
      setActiveHabitatProp(habitatMode);
    }
  }, [habitatMode, mascotActive, applyHabitatModeToRig]);

  if (!mascotActive) return null;

  const handleHabitatClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const liveProp = readLiveHabitatProp();
    const { nextMode, nextOrigin } = resolveNextHabitatMode(
      habitatModeRef.current,
      liveProp,
      cycleOriginRef.current,
    );
    cycleOriginRef.current = nextOrigin;
    habitatModeRef.current = nextMode;
    const rendered = applyHabitatModeToRig(nextMode);
    updatePreferences({ habitatMode: nextMode });
    const badge = nextMode === 'auto'
      ? `自动 · ${getHabitatLabel(rendered)}`
      : getHabitatLabel(nextMode);
    showHabitatBadge(badge);
  };

  const handleHabitatContextMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.preventDefault();
    event.stopPropagation();
    cycleOriginRef.current = null;
    const prevMode = habitatModeRef.current;
    habitatModeRef.current = 'auto';
    const rendered = applyHabitatModeToRig('auto');
    if (prevMode !== 'auto') {
      updatePreferences({ habitatMode: 'auto' });
    }
    showHabitatBadge(`自动 · ${getHabitatLabel(rendered)}`);
  };

  const handleHabitatMouseEnter = () => {
    if (habitatModeRef.current !== 'auto') return;
    const liveProp = readLiveHabitatProp();
    if (liveProp && liveProp !== activeHabitatProp) {
      setActiveHabitatProp(liveProp);
    }
  };

  const displayProp = habitatMode === 'auto' ? activeHabitatProp : habitatMode;
  const displayLabel = displayProp ? getHabitatLabel(displayProp) : PRISM_HABITAT_LABELS.auto;
  const triggerTitle = habitatMode === 'auto'
    ? `摆件：自动轮换${displayProp ? `（当前：${displayLabel}）` : ''} · 点击切换款式`
    : `摆件：${displayLabel}（已固定）· 点击切换下一款，右键恢复自动`;

  return (
    <div
      className="ag-cs-crab ag-cs-dual-stage prism-mascot-host"
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="mascotRig"
      data-testid="prism-mascot-rig"
      data-mascot-stage="true"
      data-habitat-pref={habitatMode}
      data-ag-no-i18n="true"
      data-ag-owned="1"
    >
      <div
        ref={stageRef}
        className="prism-mascot-host__stage"
        data-openbitfun-component="prism-suite"
        data-openbitfun-part="mascotStage"
        aria-hidden="true"
      />
      <button
        type="button"
        tabIndex={-1}
        className="prism-mascot-host__habitat-trigger"
        data-openbitfun-component="prism-suite"
        data-openbitfun-part="mascotTrigger"
        data-testid="prism-habitat-switcher"
        data-habitat-mode={habitatMode}
        data-habitat-active={displayProp || undefined}
        aria-label={triggerTitle}
        title={triggerTitle}
        onPointerDown={event => { event.stopPropagation(); }}
        onMouseEnter={handleHabitatMouseEnter}
        onClick={handleHabitatClick}
        onContextMenu={handleHabitatContextMenu}
      />
      {habitatBadge && (
        <span
          className="prism-mascot-host__habitat-toast"
          data-openbitfun-component="prism-suite"
          data-openbitfun-part="mascotToast"
          data-testid="prism-habitat-toast"
          role="status"
          aria-live="polite"
        >
          {habitatBadge}
        </span>
      )}
    </div>
  );
};
