import React, { useEffect, useRef } from 'react';
import { usePrismSuite } from './usePrismSuite';
import { loadDualMascotCore } from './vendorLoader';
import './PrismMascotRig.scss';

export interface PrismMascotRigProps {
  busy?: boolean;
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
  const { mascotActive, isDarkMode } = usePrismSuite();
  const stageRef = useRef<HTMLDivElement>(null);
  const rigRef = useRef<any>(null);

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
    let isVisible = true;
    let observer: IntersectionObserver | null = null;

    const syncVisibility = (visible: boolean) => {
      isVisible = visible;
      const rig = rigRef.current;
      if (!rig) return;
      try {
        if (visible) {
          rig.resume?.();
        } else {
          rig.park?.(true);
        }
      } catch {
        // Ignore transient rig park/resume errors.
      }
    };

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
        rigRef.current = mod.mountDualMascotStage(stageRef.current, buildState(busy));
        if (!isVisible) {
          rigRef.current?.park?.(true);
        }
      } catch {
        rigRef.current = null;
      }
    }).catch(() => undefined);

    return () => {
      cancelled = true;
      observer?.disconnect();
      try {
        (rigRef.current?.dispose || rigRef.current?.destroy)?.call(rigRef.current);
      } catch {
        // Ignore cleanup errors.
      }
      rigRef.current = null;
      if (stageEl) stageEl.textContent = '';
    };
  }, [mascotActive]);

  useEffect(() => {
    if (!mascotActive || !rigRef.current) return;
    try {
      rigRef.current.setState?.(buildState(busy));
    } catch {
      // Ignore transient state sync errors.
    }
  }, [busy, isDarkMode, mascotActive]);

  if (!mascotActive) return null;

  return (
    <div
      ref={stageRef}
      className="ag-cs-crab ag-cs-dual-stage prism-mascot-host"
      data-testid="prism-mascot-rig"
      data-mascot-stage="true"
      data-ag-no-i18n="true"
      data-ag-owned="1"
      aria-hidden="true"
    />
  );
};
