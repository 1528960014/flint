import React, { memo, useEffect, useRef } from 'react';

const SAMPLE_SECONDS = 0.075;
const SPACING = 5;
const MARK_WIDTH = 2.5;
const QUIET_THRESHOLD = 0.06;
const OLDEST_ALPHA = 0.48;
const EDGE_FADE = 28;
const UNRECORDED_ALPHA = 0.24;
const ATTACK_SECONDS = 0.025;
const RELEASE_SECONDS = 0.09;
const MAX_FRAME_SECONDS = 0.1;
const SWEEP_MS = 1200;
const SWEEP_WIDTH = 34;
const MAX_MARKS = 600;

interface VoiceTrailProps {
  getLevel: () => number;
  frozen: boolean;
  height?: number;
  className?: string;
}

interface TraceState {
  marks: number[];
  peak: number;
  windowElapsed: number;
  level: number;
}

function readTokenColor(canvas: HTMLCanvasElement, token: string, fallback: string): string {
  const style = getComputedStyle(canvas);
  return style.getPropertyValue(token).trim() || fallback;
}

export const VoiceTrail: React.FC<VoiceTrailProps> = memo(({
  getLevel,
  frozen,
  height = 24,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const getLevelRef = useRef(getLevel);
  getLevelRef.current = getLevel;
  const traceRef = useRef<TraceState>({ marks: [], peak: 0, windowElapsed: 0, level: 0 });
  const frozenRef = useRef(frozen);
  frozenRef.current = frozen;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d') ?? null;
    if (!canvas || !ctx) return;

    const trace = traceRef.current;
    const reducedMotion = typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)')
      : null;

    let rafId: number | null = null;
    let lastTime = 0;
    let sweepOrigin: number | null = null;
    let cachedColors = {
      voiceColor: readTokenColor(canvas, '--openbitfun-color-content-secondary', 'currentColor'),
      quietColor: '',
      sweepColor: '',
      sampledAt: 0,
    };
    const refreshColors = (now: number) => {
      if (cachedColors.sampledAt !== 0 && now - cachedColors.sampledAt < 2000) {
        return cachedColors;
      }
      const voiceColor = readTokenColor(canvas, '--openbitfun-color-content-secondary', 'currentColor');
      const quietColor = readTokenColor(canvas, '--openbitfun-color-content-muted', voiceColor);
      const sweepColor = readTokenColor(canvas, '--openbitfun-color-accent-default', voiceColor);
      cachedColors = { voiceColor, quietColor, sweepColor, sampledAt: now || 1 };
      return cachedColors;
    };

    const paint = (now: number) => {
      rafId = null;
      if (document.hidden) {
        lastTime = 0;
        return;
      }
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(0, Math.floor(rect.width));
      if (width > 0) {
        const targetW = Math.floor(width * dpr);
        const targetH = Math.floor(height * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }

        const dt = lastTime ? Math.min(MAX_FRAME_SECONDS, (now - lastTime) / 1000) : 0.016;
        lastTime = now;
        const isFrozen = frozenRef.current;

        if (!isFrozen) {
          sweepOrigin = null;
          const raw = Math.max(0, Math.min(1, getLevelRef.current()));
          const rate = raw > trace.level ? ATTACK_SECONDS : RELEASE_SECONDS;
          trace.level += (raw - trace.level) * Math.min(1, dt / rate);
          trace.peak = Math.max(trace.peak, trace.level);
          trace.windowElapsed += dt;
          if (trace.windowElapsed >= SAMPLE_SECONDS) {
            trace.marks.push(trace.peak);
            if (trace.marks.length > MAX_MARKS) {
              trace.marks.shift();
            }
            trace.peak = trace.level;
            trace.windowElapsed %= SAMPLE_SECONDS;
          }
        }

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);

        const { voiceColor, quietColor, sweepColor } = refreshColors(now);

        const tallest = Math.max(MARK_WIDTH, height - 4);
        const count = Math.floor((width - 4) / SPACING) + 2;
        const progress = trace.windowElapsed / SAMPLE_SECONDS;

        let sweepX: number | null = null;
        if (isFrozen && !reducedMotion?.matches) {
          const reach = SWEEP_WIDTH * 2;
          sweepOrigin ??= now;
          sweepX = (((now - sweepOrigin) % SWEEP_MS) / SWEEP_MS) * (width + 2 * reach) - reach;
        }

        for (let index = 0; index < count; index += 1) {
          const x = width - 3 - (index + progress) * SPACING;
          if (x < 1) break;

          const edge = Math.min(1, x / EDGE_FADE);
          const value = index === 0 ? trace.peak : trace.marks[trace.marks.length - index];
          const recorded = value !== undefined;
          const age = OLDEST_ALPHA + (1 - OLDEST_ALPHA) * (1 - index / count);

          let markHeight = MARK_WIDTH;
          let color = quietColor;
          let alpha = UNRECORDED_ALPHA * edge;

          if (recorded) {
            const speaking = value > QUIET_THRESHOLD;
            markHeight = speaking
              ? Math.max(MARK_WIDTH, Math.pow(value, 0.78) * tallest)
              : MARK_WIDTH;
            color = speaking ? voiceColor : quietColor;
            alpha = (speaking ? 0.9 : 0.48) * age * edge;
          }

          if (sweepX !== null) {
            const dist = Math.abs(x - sweepX);
            if (dist < SWEEP_WIDTH) {
              const boost = 1 - dist / SWEEP_WIDTH;
              color = sweepColor;
              alpha = Math.min(1, alpha + boost * 0.6);
            }
          }

          ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
          ctx.fillStyle = color;
          const top = height / 2 - markHeight / 2;
          const left = x - MARK_WIDTH / 2;
          ctx.beginPath();
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(left, top, MARK_WIDTH, markHeight, MARK_WIDTH / 2);
            ctx.fill();
          } else {
            ctx.fillRect(left, top, MARK_WIDTH, markHeight);
          }
        }
      }
      rafId = requestAnimationFrame(paint);
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        lastTime = 0;
      } else if (rafId === null) {
        rafId = requestAnimationFrame(paint);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (!document.hidden) {
      rafId = requestAnimationFrame(paint);
    }
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [height]);

  return (
    <canvas
      ref={canvasRef}
      className={`flint-voice-trail ${className}`.trim()}
      style={{ height: `${height}px` }}
      aria-hidden="true"
    />
  );
});

VoiceTrail.displayName = 'VoiceTrail';
