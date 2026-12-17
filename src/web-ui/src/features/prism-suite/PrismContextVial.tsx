import React, { useEffect, useMemo, useRef } from 'react';
import type { AntigravityUsageSnapshot } from '@/features/antigravity/types';
import { AntigravityQuotaGrid } from './AntigravityQuotaGrid';
import { collectPrismUsageSnapshot, formatCompactUsageNumber } from './prismUsageStore';
import { usePrismSuite } from './usePrismSuite';
import { loadVialCore } from './vendorLoader';
import './PrismContextVial.scss';

export interface PrismContextVialGlyphProps {
  percentage: number;
  tone?: string;
}

/**
 * Compact composer bar vial trigger (matching obsidian-prism optics).
 */
export const PrismContextVialGlyph: React.FC<PrismContextVialGlyphProps> = ({
  percentage,
  tone = 'normal',
}) => {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percentage) ? percentage : 0));
  const fillPct = clamped === 0 ? 0 : Math.max(12, clamped);
  const resolvedTone = clamped >= 88 ? 'danger' : clamped >= 72 ? 'warning' : tone;

  return (
    <span
      className="prism-context-vial"
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="contextVial"
      data-testid="prism-context-vial"
      data-vial-tone={resolvedTone}
      aria-hidden="true"
    >
      <span className="prism-context-vial__cap" />
      <span className="prism-context-vial__tube" data-openbitfun-component="prism-suite" data-openbitfun-part="vialTube">
        <span
          className="prism-context-vial__liquid"
          style={{ transform: `translate3d(0, ${100 - fillPct}%, 0)` }}
        >
          <span className="prism-context-vial__wave prism-context-vial__wave--back" />
          <span className="prism-context-vial__wave prism-context-vial__wave--front" />
          {fillPct >= 18 && <span className="prism-context-vial__bubble prism-context-vial__bubble--1" />}
          {fillPct >= 42 && <span className="prism-context-vial__bubble prism-context-vial__bubble--2" />}
        </span>
        <span className="prism-context-vial__ticks" />
        <span className="prism-context-vial__glint" />
      </span>
    </span>
  );
};

export interface PrismPhysicalVialStageProps {
  currentTokens: number;
  maxTokens: number;
  streaming?: boolean;
  ratios?: [number, number, number];
}

/**
 * Physical Shallow-Water Vial Canvas powered by vendored `vial-core.js`,
 * driven strictly by the active session's real context window and breakdown.
 */
export const PrismPhysicalVialStage: React.FC<PrismPhysicalVialStageProps> = ({
  currentTokens,
  maxTokens,
  streaming = false,
  ratios,
}) => {
  const { isDarkMode, appearanceId, prefs } = usePrismSuite();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const safeMax = maxTokens > 0 ? maxTokens : 200_000;
  const fill = safeMax > 0 ? Math.max(0, Math.min(1, currentTokens / safeMax)) : 0;
  const resolvedRatios: [number, number, number] = ratios && (ratios[0] + ratios[1] + ratios[2] > 0)
    ? ratios
    : [fill * 0.18, fill * 0.58, fill * 0.24];

  const stateRef = useRef({
    fill,
    maxTokens: safeMax,
    isDark: isDarkMode,
    streaming,
    accentTone: prefs.accentTone,
    palette: appearanceId === 'flint-prism-warm' ? 'warm' : 'obsidian',
    lightPreset: appearanceId === 'flint-prism-alabaster' ? 'alabaster' : 'crystal',
    ratios: resolvedRatios,
  });
  stateRef.current = {
    fill,
    maxTokens: safeMax,
    isDark: isDarkMode,
    streaming,
    accentTone: prefs.accentTone,
    palette: appearanceId === 'flint-prism-warm' ? 'warm' : 'obsidian',
    lightPreset: appearanceId === 'flint-prism-alabaster' ? 'alabaster' : 'crystal',
    ratios: resolvedRatios,
  };

  const minFrameIntervalRef = useRef(prefs.reducedBlur ? 50 : 33);
  minFrameIntervalRef.current = prefs.reducedBlur ? 50 : 33;

  const instRef = useRef<any>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    let disposed = false;
    let rafId = 0;
    let lastTs = 0;
    let lastStepTs = 0;
    let windowBlurred = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
      ? !document.hasFocus()
      : false;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;

    let wakeLoopRef: (() => void) | null = null;
    const pauseLoop = () => {
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    const onWindowBlur = () => {
      windowBlurred = true;
      pauseLoop();
    };
    const onWindowFocus = () => {
      windowBlurred = false;
      if (!disposed && !document.hidden) wakeLoopRef?.();
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        pauseLoop();
      } else if (!disposed && !windowBlurred) {
        wakeLoopRef?.();
      }
    };
    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);

    void loadVialCore().then(core => {
      if (disposed || !canvasRef.current || !core?.mountPhysicalWaterVial) return;
      const tick = (now: number) => {
        if (disposed || !instRef.current || document.hidden || windowBlurred) {
          rafId = 0;
          return;
        }
        const minInterval = minFrameIntervalRef.current;
        if (!reduceMotion && lastStepTs > 0 && now >= lastStepTs && now - lastStepTs < minInterval) {
          rafId = window.requestAnimationFrame(tick);
          return;
        }
        const dt = lastTs > 0 ? Math.min(0.05, (now - lastTs) / 1000) : 0.016;
        lastTs = now;
        lastStepTs = now;
        instRef.current.step(dt);
        if (!instRef.current.isSettled()) {
          rafId = window.requestAnimationFrame(tick);
        } else {
          rafId = 0;
        }
      };
      const wakeLoop = () => {
        if (disposed || rafId || document.hidden || windowBlurred) return;
        lastTs = performance.now();
        lastStepTs = 0;
        rafId = window.requestAnimationFrame(tick);
      };
      wakeLoopRef = wakeLoop;

      const inst = core.mountPhysicalWaterVial(canvasRef.current, {
        fill: stateRef.current.fill,
        isDark: stateRef.current.isDark,
        streaming: stateRef.current.streaming,
        reduceMotion,
        getState: () => stateRef.current,
        onWake: wakeLoop,
      });
      instRef.current = inst;
      if (!reduceMotion) {
        inst.agitate(1.35);
      }
      wakeLoop();
    }).catch(() => undefined);

    return () => {
      disposed = true;
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pauseLoop();
      try {
        instRef.current?.dispose?.();
      } catch {
        // Ignore cleanup errors.
      }
      instRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!instRef.current) return;
    instRef.current.setTheme(isDarkMode);
    instRef.current.setLevel(fill);
    instRef.current.wake();
  }, [fill, isDarkMode, prefs.accentTone, appearanceId, streaming]);

  const pct = Math.round(fill * 1000) / 10;
  const capLabel = safeMax >= 1_000_000
    ? `${(safeMax / 1_000_000).toFixed(safeMax % 1_000_000 === 0 ? 0 : 1)}M`
    : safeMax >= 1_000
      ? `${Math.round(safeMax / 1_000)}K`
      : String(safeMax);

  return (
    <div
      className="prism-vial-stage"
      data-openbitfun-component="prism-suite"
      data-openbitfun-part="vialStage"
      data-testid="prism-physical-vial-stage"
      onClick={() => {
        instRef.current?.agitate?.(1.9);
        instRef.current?.spawnDroplet?.();
      }}
      onMouseMove={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        const normX = ((event.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
        instRef.current?.tilt?.(normX * 0.14);
      }}
      title="点击轻晃液体试管"
    >
      <div className="prism-vial-stage__top">
        <span className="prism-vial-stage__cap">{capLabel}</span>
        <span className="prism-vial-stage__pct">{pct.toFixed(1)}%</span>
      </div>
      <canvas
        ref={canvasRef}
        className="prism-vial-stage__canvas"
        width={96}
        height={220}
      />
      <div className="prism-vial-stage__footer">
        {streaming ? 'STREAMING' : fill >= 0.85 ? 'HIGH LOAD' : 'ACTIVE'}
      </div>
    </div>
  );
};

export interface PrismDualWindowQuotaProps {
  currentTokens: number;
  maxTokens: number;
  ratios?: [number, number, number];
  turnsCount?: number;
  toolCallCount?: number;
  modelName?: string;
  isAntigravitySession?: boolean;
  initialAntigravityUsage?: AntigravityUsageSnapshot | null;
}

/**
 * Session Context Telemetry & Physical Vial panel inside ContextUsagePopover.
 * For Antigravity sessions, displays official `agy usage --json` 5h / 7d quotas
 * paired with the active session context vial; for other engines, displays
 * strictly real session context telemetry.
 */
export const PrismDualWindowQuota: React.FC<PrismDualWindowQuotaProps> = ({
  currentTokens,
  maxTokens,
  ratios,
  turnsCount = 0,
  toolCallCount = 0,
  modelName,
  isAntigravitySession = false,
  initialAntigravityUsage,
}) => {
  const snapshot = useMemo(() => collectPrismUsageSnapshot(), []);
  const safeCurrent = Math.max(0, Math.round(Number.isFinite(currentTokens) ? currentTokens : 0));
  const safeMax = Math.max(0, Math.round(Number.isFinite(maxTokens) ? maxTokens : 0));
  const remainingTokens = Math.max(0, safeMax - safeCurrent);
  const usedPct = safeMax > 0 ? Math.min(100, Math.round((safeCurrent / safeMax) * 100)) : 0;
  const remainingPct = safeMax > 0 ? Math.max(0, 100 - usedPct) : 100;

  const avgTokensPerTurn = turnsCount > 0 && safeCurrent > 0
    ? Math.max(1_000, Math.round(safeCurrent / turnsCount))
    : 8_000;
  const estRemainingTurns = safeMax > 0 ? Math.floor(remainingTokens / avgTokensPerTurn) : null;
  const toolRatioPct = ratios
    ? Math.min(100, Math.max(toolCallCount > 0 ? 8 : 0, Math.round((ratios[2] / Math.max(0.01, ratios[0] + ratios[1] + ratios[2])) * 100)))
    : 0;

  const badgeText = snapshot.cacheEfficiencyPct !== null
    ? `Cache ${snapshot.cacheEfficiencyPct}%`
    : modelName
      ? modelName.split('/').pop() ?? modelName
      : `${usedPct}%`;

  const sessionTelemetryBars = (
    <div className="prism-quota-panel__bars">
      <div className="prism-quota-panel__bar-row">
        <div className="prism-quota-panel__bar-meta">
          <span className="prism-quota-panel__bar-name">✦ 已占用窗口</span>
          <span className="prism-quota-panel__bar-val">
            {formatCompactUsageNumber(safeCurrent)} / {formatCompactUsageNumber(safeMax)} ({usedPct}%)
          </span>
        </div>
        <div className="prism-quota-panel__bar-track">
          <div
            className="prism-quota-panel__bar-fill prism-quota-panel__bar-fill--cobalt"
            style={{ transform: `scaleX(${Math.max(safeCurrent > 0 ? 4 : 0, usedPct) / 100})` }}
          />
        </div>
      </div>

      <div className="prism-quota-panel__bar-row">
        <div className="prism-quota-panel__bar-meta">
          <span className="prism-quota-panel__bar-name">✦ 对话与工具体量</span>
          <span className="prism-quota-panel__bar-val">
            {turnsCount} 轮对话 · {toolCallCount} 次工具
          </span>
        </div>
        <div className="prism-quota-panel__bar-track">
          <div
            className="prism-quota-panel__bar-fill prism-quota-panel__bar-fill--iris"
            style={{ transform: `scaleX(${Math.max(turnsCount > 0 ? 10 : 0, toolRatioPct) / 100})` }}
          />
        </div>
      </div>

      <div className="prism-quota-panel__bar-row">
        <div className="prism-quota-panel__bar-meta">
          <span className="prism-quota-panel__bar-name">✦ 剩余可用空间</span>
          <span className="prism-quota-panel__bar-val">
            {formatCompactUsageNumber(remainingTokens)} tok ({remainingPct}%)
          </span>
        </div>
        <div className="prism-quota-panel__bar-track">
          <div
            className="prism-quota-panel__bar-fill prism-quota-panel__bar-fill--cyan"
            style={{ transform: `scaleX(${remainingPct / 100})` }}
          />
        </div>
      </div>
    </div>
  );

  const compactSessionStrip = (
    <div className="prism-agy-session-strip">
      <div className="prism-quota-panel__bar-meta">
        <span className="prism-quota-panel__bar-name">当前窗口</span>
        <span className="prism-quota-panel__bar-val">
          {formatCompactUsageNumber(safeCurrent)} / {formatCompactUsageNumber(safeMax)} ({usedPct}%)
          {turnsCount > 0 ? ` · ${turnsCount} 轮 · ${toolCallCount} 工具` : ''}
        </span>
      </div>
      <div className="prism-quota-panel__bar-track">
        <div
          className="prism-quota-panel__bar-fill prism-quota-panel__bar-fill--cobalt"
          style={{ transform: `scaleX(${Math.max(safeCurrent > 0 ? 4 : 0, usedPct) / 100})` }}
        />
      </div>
    </div>
  );

  const footerSummary = estRemainingTurns !== null
    ? `窗口上限 ${formatCompactUsageNumber(safeMax)} tok${estRemainingTurns > 0 ? ` · 预计还可续聊 ~${estRemainingTurns} 轮` : ' · 建议压缩上下文'}`
    : undefined;

  return (
    <div className="prism-quota-panel" data-openbitfun-component="prism-suite" data-openbitfun-part="quotaPanel" data-testid="prism-dual-window-quota">
      <div className="prism-quota-panel__split">
        <PrismPhysicalVialStage currentTokens={safeCurrent} maxTokens={safeMax} ratios={ratios} />

        {isAntigravitySession ? (
          <AntigravityQuotaGrid
            initialSnapshot={initialAntigravityUsage}
            badgeText={badgeText}
            sessionStrip={compactSessionStrip}
            footerSummary={footerSummary}
            fallbackContent={sessionTelemetryBars}
          />
        ) : (
          <div className="prism-quota-panel__right">
            <div className="prism-quota-panel__header">
              <span className="prism-quota-panel__title">当前会话上下文实况</span>
              <span className="prism-quota-panel__badge">{badgeText}</span>
            </div>

            {sessionTelemetryBars}

            {footerSummary && (
              <div className="prism-quota-panel__forecast">
                {footerSummary}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
