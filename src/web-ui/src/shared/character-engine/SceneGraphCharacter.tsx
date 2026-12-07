import React, { useEffect, useRef, useState } from 'react';
import { createLogger } from '@/shared/utils/logger';
import {
  loadCharacterAnimation,
  preloadAnimationTextures,
} from './characterPackLoader';
import {
  applySceneFrame,
  buildSceneSvg,
  compileSceneGraph,
} from './sceneGraphCompiler';
import type { CharacterState } from './types';
import './SceneGraphCharacter.scss';

const log = createLogger('SceneGraphCharacter');

export interface SceneGraphCharacterProps {
  packId: string;
  characterIndex: number;
  state?: CharacterState;
  variant?: number;
  /** When false, renders static t=0 frame with zero rAF overhead. */
  animate?: boolean;
  /** Target animation frame rate cap (default 30 for desktop pet, 20 for cards). */
  fps?: number;
  /** Normalized initial phase [0, 1) to desynchronize adjacent characters. */
  initialPhase?: number;
  /** Horizontally mirror the character (e.g. left-ward drag run). */
  flipX?: boolean;
  /** 'tight' zooms past Peeko's outer animation margin for crisp avatars; 'stage' keeps full animation headroom; 'raw' applies no CSS transform for exact bbox seating. */
  framing?: 'tight' | 'stage' | 'raw';
  /** Called immediately after the compiled SVG is mounted with its initial frame applied. */
  onSvgReady?: (svg: SVGSVGElement, viewBox: [number, number, number, number]) => void;
  /** Play once and stop at the final frame (overrides animation.once when provided). */
  once?: boolean;
  onOnceComplete?: () => void;
  size?: number | string;
  className?: string;
  'aria-label'?: string;
  'aria-hidden'?: boolean;
}

export const SceneGraphCharacter: React.FC<SceneGraphCharacterProps> = ({
  packId,
  characterIndex,
  state = 'idle',
  variant,
  animate = true,
  fps = 30,
  initialPhase = 0,
  flipX = false,
  framing = 'tight',
  onSvgReady,
  once,
  onOnceComplete,
  size,
  className = '',
  'aria-label': ariaLabel,
  'aria-hidden': ariaHidden = true,
}) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const onOnceCompleteRef = useRef(onOnceComplete);
  onOnceCompleteRef.current = onOnceComplete;
  const onSvgReadyRef = useRef(onSvgReady);
  onSvgReadyRef.current = onSvgReady;

  const [inView, setInView] = useState(true);
  const [styleVisible, setStyleVisible] = useState(true);
  const [pageVisible, setPageVisible] = useState(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );
  const [windowFocused, setWindowFocused] = useState(() =>
    typeof document === 'undefined' || typeof document.hasFocus !== 'function'
      ? true
      : document.hasFocus(),
  );
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => setPageVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onFocus = () => setWindowFocused(true);
    const onBlur = () => setWindowFocused(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(mq.matches);
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    const el = hostRef.current;
    if (!animate || !el) {
      setInView(true);
      setStyleVisible(true);
      return;
    }

    const syncComputedVisibility = () => {
      if (!el.isConnected || typeof window === 'undefined') {
        setStyleVisible(false);
        return;
      }
      const computed = window.getComputedStyle(el);
      setStyleVisible(computed.visibility !== 'hidden' && computed.display !== 'none');
    };
    syncComputedVisibility();

    const observer = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
        (entries) => {
          const entry = entries[0];
          if (entry) setInView(entry.isIntersecting);
          syncComputedVisibility();
        },
        { rootMargin: '64px' },
      )
      : null;
    observer?.observe(el);

    let ancestorObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      const hosts = [
        el.closest?.('[data-session-slot-active]'),
        el.closest?.('[data-openbitfun-scene-id]'),
      ].filter((node): node is Element => Boolean(node));
      if (hosts.length > 0) {
        ancestorObserver = new MutationObserver(() => syncComputedVisibility());
        for (const host of hosts) {
          ancestorObserver.observe(host, {
            attributes: true,
            attributeFilter: ['class', 'style', 'aria-hidden', 'data-session-slot-active'],
          });
        }
      }
    }

    return () => {
      observer?.disconnect();
      ancestorObserver?.disconnect();
    };
  }, [animate]);

  const shouldRunLoop = animate && inView && styleVisible && pageVisible && windowFocused && !reducedMotion;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let rafId = 0;
    let timerId: number | null = null;

    void (async () => {
      try {
        const { anim, pack } = await loadCharacterAnimation(packId, characterIndex, state, variant);
        if (cancelled) return;
        const textures = await preloadAnimationTextures(pack, anim);
        if (cancelled) return;

        const resolveHref = (raw: string): string => {
          if (!raw || /^(data:|https?:|#|\/|\.\.?\/)/.test(raw)) return raw;
          const fileName = raw.replace(/^.*[\\/]/, '');
          return textures.get(fileName) ?? `${pack.packagePath}/textures/${fileName}`;
        };

        const compiled = compileSceneGraph(anim);
        const built = buildSceneSvg(compiled, resolveHref);

        const startPhase = Number.isFinite(initialPhase) ? ((initialPhase % 1) + 1) % 1 : 0;
        applySceneFrame(built, startPhase, resolveHref, true);

        host.replaceChildren(built.svg);
        onSvgReadyRef.current?.(built.svg, compiled.vb);

        if (!shouldRunLoop) return;

        const playOnce = once ?? compiled.once;
        const durationSec = compiled.duration;
        const frameIntervalMs = 1000 / Math.max(1, fps);
        let phase = startPhase;
        let lastTs = performance.now();
        let lastRenderTs = lastTs;
        let finishedOnce = false;

        const scheduleNext = () => {
          if (cancelled) return;
          if (frameIntervalMs >= 32) {
            timerId = window.setTimeout(() => {
              timerId = null;
              if (!cancelled) {
                rafId = window.requestAnimationFrame(tick);
              }
            }, frameIntervalMs);
          } else {
            rafId = window.requestAnimationFrame(tick);
          }
        };

        const tick = (now: number) => {
          rafId = 0;
          if (cancelled) return;
          const dtSec = Math.min(0.1, Math.max(0, (now - lastTs) / 1000));
          lastTs = now;

          if (now - lastRenderTs >= frameIntervalMs - 2) {
            lastRenderTs = now;
            phase += dtSec / durationSec;
            if (playOnce) {
              if (phase >= 1) {
                phase = 1;
                applySceneFrame(built, 1, resolveHref, false);
                if (!finishedOnce) {
                  finishedOnce = true;
                  onOnceCompleteRef.current?.();
                }
                return;
              }
            } else {
              phase %= 1;
            }
            applySceneFrame(built, phase, resolveHref, false);
          }
          scheduleNext();
        };

        scheduleNext();
      } catch (error) {
        if (!cancelled) {
          log.warn(`Failed to render character ${packId}#${characterIndex} (${state})`, error);
        }
      }
    })();

    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [packId, characterIndex, state, variant, shouldRunLoop, fps, initialPhase, once]);

  const style: React.CSSProperties | undefined = size !== undefined
    ? {
      width: typeof size === 'number' ? `${size}px` : size,
      height: typeof size === 'number' ? `${size}px` : size,
    }
    : undefined;

  return (
    <div
      ref={hostRef}
      className={[
        'scene-graph-character',
        framing === 'tight'
          ? 'scene-graph-character--tight'
          : framing === 'stage'
            ? 'scene-graph-character--stage'
            : 'scene-graph-character--raw',
        flipX ? 'scene-graph-character--flip-x' : '',
        className,
      ].filter(Boolean).join(' ')}
      style={style}
      data-character-pack={packId}
      data-character-index={characterIndex}
      data-character-state={state}
      role={ariaHidden ? undefined : 'img'}
      aria-label={ariaHidden ? undefined : ariaLabel}
      aria-hidden={ariaHidden ? 'true' : undefined}
    />
  );
};

SceneGraphCharacter.displayName = 'SceneGraphCharacter';
