import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useEffect, useRef, useState } from 'react';
import { channelColorVar, formatPct, formatUsd, splitToken } from './homeFormat';
import type { HomeTelemetrySnapshot } from './homeTelemetryTypes';

export interface HomeFlipCardsProps {
  snapshot: HomeTelemetrySnapshot;
}

function useAnimatedValue(target: number, durationMs = 280): number {
  const [display, setDisplay] = useState(target);
  const prevRef = useRef(target);

  useEffect(() => {
    const from = prevRef.current;
    prevRef.current = target;
    if (Math.abs(target - from) < 0.01) {
      setDisplay(target);
      return;
    }
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      setDisplay(target);
      return;
    }
    let rafId = 0;
    let startTs = 0;
    const tick = (ts: number) => {
      if (!startTs) startTs = ts;
      const p = Math.min(1, (ts - startTs) / durationMs);
      const eased = 1 - Math.pow(1 - p, 3);
      setDisplay(from + (target - from) * eased);
      if (p < 1) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [durationMs, target]);

  return display;
}

export const HomeFlipCards: React.FC<HomeFlipCardsProps> = ({ snapshot }) => {
  const { t } = useI18n('scenes/personal-overview');
  const ready = !snapshot.loading && !snapshot.errorStatus;
  const [flipCache, setFlipCache] = useState(false);
  const [flipCost, setFlipCost] = useState(false);

  const animatedCachePct = Math.round(useAnimatedValue(snapshot.cacheHitPct ?? 0, 300));
  const animatedCostUsd = useAnimatedValue(snapshot.pricedCostSum, 320);

  const mainPct = Math.round(
    (snapshot.focusMain / Math.max(1, snapshot.focusMain + snapshot.focusSub)) * 100,
  );
  const subPct = Math.max(0, 100 - mainPct);

  let costFoot: string;
  if (!ready) {
    costFoot = t(snapshot.loading ? 'usage.loading' : 'usage.failed');
  } else if (snapshot.focusChannel && !snapshot.focusChannel.priced) {
    costFoot = `${snapshot.focusChannel.name} · ${t('usage.unpriced')}`;
  } else if (snapshot.focusChannel && snapshot.focusChannel.priced) {
    costFoot = `占总估算 ${formatPct(snapshot.pricedCostSum, snapshot.globalCostSum)} · ${snapshot.focusChannel.name}`;
  } else if (snapshot.unpricedChannels > 0) {
    costFoot = t('usage.excludesUnpriced', { channels: snapshot.unpricedChannels });
  } else if (snapshot.costLedger.length === 0) {
    costFoot = '暂未产生渠道账单记录';
  } else {
    costFoot = t('usage.referenceCost');
  }

  const fourRows = [
    { label: '缓存读取', val: snapshot.cacheRead, color: 'var(--flint-home-ok)' },
    { label: '新增输入', val: snapshot.input, color: 'var(--flint-home-c1)' },
    { label: '缓存写入', val: snapshot.cacheWrite, color: 'var(--flint-home-c2)' },
    { label: '模型输出', val: snapshot.output, color: 'var(--flint-home-c4)' },
  ];

  const maxLedger = Math.max(1, ...snapshot.costLedger.map(item => item.tokens));
  const costBackTitle = snapshot.focusChannel ? '渠道模型账单' : '渠道费用明细';
  const activeChannels = snapshot.channels.filter((ch) => ch.focusTokens > 0);

  const handleCardKeyDown = (e: React.KeyboardEvent, toggle: () => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggle();
    }
  };

  return (
    <section className="flint-home__flip-row" aria-label="缓存命中率与估算费用">
      {/* Card 1: Cache Hit Rate <-> 4-Way Token Breakdown */}
      <div className="flint-home__flip-scene">
        <div
          className={`flint-home__flip-card${flipCache ? ' is-flipped' : ''}`}
          role="button"
          tabIndex={0}
          aria-pressed={flipCache}
          aria-label="缓存命中率卡片，点击翻面查看四维拆解"
          data-testid="flint-home-flip-cache"
          onClick={() => setFlipCache((prev) => !prev)}
          onKeyDown={(e) => handleCardKeyDown(e, () => setFlipCache((prev) => !prev))}
        >
          <div className="flint-home__flip-face">
            <div className="flint-home__flip-top">
              <span className="flint-home__flip-code">缓存命中率</span>
              <span className="flint-home__flip-hint">↻ 翻面拆解</span>
            </div>
            <div className="flint-home__flip-mid">
              <div className="flint-home__flip-big flint-home__flip-big--ok flint-home__num" data-testid="flint-home-cache-pct">
                {ready && snapshot.cacheHitPct !== null ? `${animatedCachePct}%` : '—'}
              </div>
              <div className="flint-home__flip-meter">
                <span style={{ width: `${snapshot.cacheHitPct ?? 0}%`, background: 'var(--flint-home-ok)' }} />
                <span style={{ width: `${Math.max(0, snapshot.cacheHitPct === null ? 0 : 100 - snapshot.cacheHitPct)}%`, background: 'var(--flint-home-c1)' }} />
              </div>
            </div>
            <div className="flint-home__flip-foot flint-home__num">
              新增 Fresh <strong>{ready && snapshot.cacheReportedInput ? splitToken(snapshot.fresh).text : '—'}</strong> · 主/子 {ready && snapshot.focusMain + snapshot.focusSub > 0 ? `${mainPct}%/${subPct}%` : '—'}
            </div>
          </div>

          <div className="flint-home__flip-face flint-home__flip-face--back">
            <div className="flint-home__flip-top">
              <span className="flint-home__flip-code">四维 Token 拆解</span>
              <span className="flint-home__flip-hint">↺ 翻回</span>
            </div>
            <div className="flint-home__back-list">
              {!!snapshot.unknownCacheInput && <small>{t('usage.cacheCoverage', { tokens: splitToken(snapshot.unknownCacheInput).text })}</small>}
              {fourRows.map((row) => {
                const w = snapshot.focusTotal > 0 ? (row.val / snapshot.focusTotal) * 100 : 0;
                return (
                  <div className="flint-home__back-row" key={row.label}>
                    <div className="flint-home__back-row-top">
                      <span className="flint-home__back-row-label">
                        <span className="flint-home__back-dot" style={{ background: row.color }} />
                        {row.label}
                      </span>
                      <span className="flint-home__back-row-val flint-home__num">
                        {ready ? splitToken(row.val).text : '—'}
                      </span>
                    </div>
                    <div className="flint-home__back-track">
                      <span style={{ width: `${w}%`, background: row.color }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Card 2: Estimated Cost <-> Channel / Model Ledger */}
      <div className="flint-home__flip-scene">
        <div
          className={`flint-home__flip-card${flipCost ? ' is-flipped' : ''}`}
          role="button"
          tabIndex={0}
          aria-pressed={flipCost}
          aria-label="估算费用卡片，点击翻面查看渠道明细"
          data-testid="flint-home-flip-cost"
          onClick={() => setFlipCost((prev) => !prev)}
          onKeyDown={(e) => handleCardKeyDown(e, () => setFlipCost((prev) => !prev))}
        >
          <div className="flint-home__flip-face">
            <div className="flint-home__flip-top">
              <span className="flint-home__flip-code">估算费用</span>
              <span className="flint-home__flip-hint">↻ 渠道明细</span>
            </div>
            <div className="flint-home__flip-mid">
              <div className="flint-home__flip-big flint-home__num" data-testid="flint-home-est-cost">
                {ready && snapshot.hasPricedUsage !== false ? formatUsd(animatedCostUsd) : '—'}
              </div>
              <div className="flint-home__flip-meter">
                {activeChannels.length > 0 ? (
                  activeChannels.map((ch) => {
                    const share = (ch.focusTokens / Math.max(1, snapshot.focusTotal)) * 100;
                    return (
                      <span
                        key={ch.id}
                        style={{ width: `${share}%`, background: channelColorVar(ch.series) }}
                      />
                    );
                  })
                ) : (
                  <span style={{ width: '100%', background: 'var(--flint-home-surface-3)' }} />
                )}
              </div>
            </div>
            <div className="flint-home__flip-foot">{costFoot}</div>
          </div>

          <div className="flint-home__flip-face flint-home__flip-face--back">
            <div className="flint-home__flip-top">
              <span className="flint-home__flip-code">{costBackTitle}</span>
              <span className="flint-home__flip-hint">↺ 翻回</span>
            </div>
            <div className="flint-home__back-list">
              {snapshot.costLedger.length > 0 ? (
                snapshot.costLedger.map((item, idx) => {
                  const w = (item.tokens / maxLedger) * 100;
                  const col = channelColorVar(item.series);
                  const valText = item.priced
                    ? formatUsd(item.costUSD)
                    : `${splitToken(item.tokens).text} · ${t('usage.unpriced')}`;
                  return (
                    <div className="flint-home__back-row" key={`${item.label}-${idx}`}>
                      <div className="flint-home__back-row-top">
                        <span className="flint-home__back-row-label">
                          <span className="flint-home__back-dot" style={{ background: col }} />
                          {item.label}
                        </span>
                        <span className="flint-home__back-row-val flint-home__num">{valText}</span>
                      </div>
                      <div className="flint-home__back-track">
                        <span style={{ width: `${w}%`, background: col }} />
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="flint-home__back-empty">当前筛选区间暂无渠道账单明细</div>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
