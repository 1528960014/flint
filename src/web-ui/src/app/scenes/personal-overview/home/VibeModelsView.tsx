import React from 'react';
import { formatUsd, formatVibeTokens, shortKeyHash } from './homeFormat';
import type { HomeTelemetrySnapshot, HomeTimeRange } from './homeTelemetryTypes';
import { shortProviderTag } from './VibeProviderIcons';
import { HOME_TREND_RANGES, HOME_TREND_RANGE_LABEL_KEYS } from './VibeTrendChartCard';
import type { VibeProviderQuota } from './useVibeQuotaProviders';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export interface VibeModelsViewProps {
  snapshot: HomeTelemetrySnapshot;
  range: HomeTimeRange;
  locale: string;
  /** Strictly resolved by PersonalOverviewScene — never falls back to unrelated Antigravity pools (P1-19). */
  quotaContext: VibeProviderQuota | null;
  isVirtualQuotaOnly?: boolean;
  onRangeChange: (range: HomeTimeRange) => void;
  onRefreshQuota: () => void;
}

export const VibeModelsView: React.FC<VibeModelsViewProps> = ({
  snapshot,
  range,
  locale,
  quotaContext,
  isVirtualQuotaOnly = false,
  onRangeChange,
  onRefreshQuota,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const ready = !snapshot.loading && !snapshot.errorStatus;
  const quotaOnly = isVirtualQuotaOnly || Boolean(snapshot.isQuotaOnly);
  const hasPools = Boolean(
    quotaContext
    && (quotaContext.canDisplayLiveQuota || quotaContext.hasHistoricalQuota)
    && quotaContext.pools.length > 0,
  );
  const models = quotaOnly ? [] : snapshot.modelsLeaderboard;
  const topTokens = models[0]?.tokens ?? 1;

  // Strictly use active-slice focusTokens/requests/cost/cacheRate (fixes P0-04!)
  const activeSliceChannels = quotaOnly
    ? []
    : snapshot.channels.filter((ch) => ch.focusTokens > 0);

  const dupNames = new Map<string, number>();
  for (const ch of activeSliceChannels) {
    dupNames.set(ch.name, (dupNames.get(ch.name) ?? 0) + 1);
  }

  const pendingSuffix = t('home.modelsView.pendingSuffix');

  return (
    <section className="vb-models-grid" data-testid="flint-home-models-view">
      {/* Left Column: Official Quota Pools (when applicable) + Active-Slice Channel Distribution */}
      <article className="vb-card vb-pools-card">
        <div className="vb-card-head">
          <h2 className="vb-card-title">
            {hasPools
              ? (quotaContext?.canDisplayLiveQuota
                ? t('home.modelsView.titlePools')
                : t('home.modelsView.titleHistoricalPools'))
              : t('home.modelsView.titleChannels')}
          </h2>
          <div className="vb-card-head-chips">
            {hasPools && quotaContext ? (
              <>
                {quotaContext.hasHistoricalQuota ? (
                  <span className="vb-kpi-badge is-warn">
                    {quotaContext.freshness === 'stale_reset_passed'
                      ? t('home.modelsView.resetPassedBadge')
                      : quotaContext.freshness === 'stale_ttl'
                        ? t('home.modelsView.staleBadge')
                        : t('home.modelsView.cachedBadge')}
                  </span>
                ) : quotaContext.planLabel ? (
                  <span className="vb-chip-accent">{quotaContext.planLabel}</span>
                ) : null}
                <button
                  type="button"
                  className="vb-chip-btn"
                  disabled={quotaContext.refreshing}
                  onClick={onRefreshQuota}
                >
                  {quotaContext.refreshing ? t('home.modelsView.refreshing') : quotaContext.engineBadge}
                </button>
              </>
            ) : (
              <span className="vb-chip-muted">
                {snapshot.focusLabel
                  ? t('home.modelsView.filterScope', { label: snapshot.focusLabel })
                  : t('home.modelsView.localLedger')}
              </span>
            )}
          </div>
        </div>

        <div className="vb-scroll-stack">
          {hasPools && quotaContext ? (
            quotaContext.pools.map((pool) => (
              <div className="vb-pool-box" key={pool.id}>
                <div className="vb-pool-box-head">
                  <span className="vb-pool-box-title">{pool.name.toUpperCase()}</span>
                  <span className="vb-pool-box-count">{pool.shortName}</span>
                </div>
                {pool.description ? (
                  <p className="vb-pool-models-list" title={pool.description}>
                    {pool.description}
                  </p>
                ) : null}

                {pool.weekly ? (
                  <div className="vb-hatched-bar-block">
                    <div className="vb-hatched-bar-top">
                      <span className="vb-hatched-bar-label">
                        {t('home.modelsView.weeklyQuota')}{pool.weekly.resetPassed ? pendingSuffix : ''}
                      </span>
                      <span className="vb-hatched-bar-val is-accent">
                        {pool.weekly.remainingPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div className="vb-hatched-track">
                      <div
                        className="vb-hatched-fill is-accent"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, pool.weekly.remainingPercent)) / 100})` }}
                      />
                    </div>
                    <div className="vb-hatched-bar-sub">
                      <span>{t('home.modelsView.used', { percent: pool.weekly.usedPercent.toFixed(1) })}</span>
                      <span>{pool.weekly.resetCountdown ?? '—'}</span>
                    </div>
                  </div>
                ) : null}

                {pool.fiveHour ? (
                  <div className="vb-hatched-bar-block">
                    <div className="vb-hatched-bar-top">
                      <span className="vb-hatched-bar-label">
                        {t('home.modelsView.fiveHourQuota')}{pool.fiveHour.resetPassed ? pendingSuffix : ''}
                      </span>
                      <span className="vb-hatched-bar-val">
                        {pool.fiveHour.remainingPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div className="vb-hatched-track">
                      <div
                        className="vb-hatched-fill"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, pool.fiveHour.remainingPercent)) / 100})` }}
                      />
                    </div>
                    <div className="vb-hatched-bar-sub">
                      <span>{t('home.modelsView.used', { percent: pool.fiveHour.usedPercent.toFixed(1) })}</span>
                      <span>{pool.fiveHour.resetCountdown ?? '—'}</span>
                    </div>
                  </div>
                ) : null}

                {/* Render non-standard quota windows under their actual names (P1-14) */}
                {pool.otherWindows.map((win) => (
                  <div className="vb-hatched-bar-block" key={win.id}>
                    <div className="vb-hatched-bar-top">
                      <span className="vb-hatched-bar-label">
                        {win.name}{win.resetPassed ? pendingSuffix : ''}
                      </span>
                      <span className="vb-hatched-bar-val">
                        {win.remainingPercent.toFixed(1)}%
                      </span>
                    </div>
                    <div className="vb-hatched-track">
                      <div
                        className="vb-hatched-fill"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, win.remainingPercent)) / 100})` }}
                      />
                    </div>
                    <div className="vb-hatched-bar-sub">
                      <span>{t('home.modelsView.used', { percent: win.usedPercent.toFixed(1) })}</span>
                      <span>{win.resetCountdown ?? '—'}</span>
                    </div>
                  </div>
                ))}
              </div>
            ))
          ) : null}

          {/* Active-slice Channel Distribution (strictly consistent within focus slice - P0-04) */}
          {ready && activeSliceChannels.length > 0 ? (
            <div className="vb-pool-box">
              <div className="vb-pool-box-head">
                <span className="vb-pool-box-title">
                  {snapshot.focusLabel
                    ? t('home.modelsView.channelShareTitle', { label: snapshot.focusLabel })
                    : t('home.modelsView.channelShareDefault')}
                </span>
                <span className="vb-pool-box-count">
                  {t('home.modelsView.channelsCount', { count: activeSliceChannels.length })}
                </span>
              </div>
              {activeSliceChannels.slice(0, 8).map((ch) => {
                const denom = snapshot.focusTotal > 0 ? snapshot.focusTotal : ch.focusTokens;
                const pct = denom > 0 ? (ch.focusTokens / denom) * 100 : 0;
                const displayName =
                  (dupNames.get(ch.name) ?? 0) > 1
                    ? `${ch.name} (${ch.globalPrimaryModel || shortKeyHash(ch.key)})`
                    : ch.name;
                return (
                  <div className="vb-hatched-bar-block" key={ch.key}>
                    <div className="vb-hatched-bar-top">
                      <span className="vb-hatched-bar-label">{displayName}</span>
                      <span className="vb-hatched-bar-val">
                        {formatVibeTokens(ch.focusTokens, locale)}
                      </span>
                    </div>
                    <div className="vb-hatched-track">
                      <div
                        className="vb-hatched-fill"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(100, pct)) / 100})` }}
                      />
                    </div>
                    <div className="vb-hatched-bar-sub">
                      <span>
                        {t('home.modelsView.share', { percent: pct.toFixed(1) })}
                        {ch.cacheRate != null
                          ? ` · ${t('home.modelsView.cacheHit', { percent: (ch.cacheRate * 100).toFixed(1) })}${
                              ch.cacheQuality === 'partial'
                                ? ch.cacheCoveragePct != null
                                  ? t('home.modelsView.coverageTag', { percent: ch.cacheCoveragePct })
                                  : t('home.modelsView.partialTag')
                                : ''
                            }`
                          : ''}
                      </span>
                      <span>
                        {t('home.modelsView.requests', { count: ch.requests.toLocaleString('en-US') })}
                        {ch.priced ? ` · ${formatUsd(ch.costUSD)}` : ''}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : !hasPools ? (
            <div className="vb-empty-state">
              <span>{t('home.modelsView.emptyChannels')}</span>
            </div>
          ) : null}
        </div>
      </article>

      {/* Right Column: Top Models Leaderboard */}
      <article className="vb-card vb-leaderboard-card">
        <div className="vb-card-head">
          <div className="vb-leaderboard-head-left">
            <h2 className="vb-card-title">{t('home.modelsView.leaderboardTitle')}</h2>
          </div>
          <div className="vb-range-pills vb-leader-range-pills" role="group" aria-label={t('home.modelsView.rangeAria')}>
            {HOME_TREND_RANGES.map((item) => (
              <button
                key={item}
                type="button"
                className={`vb-range-btn${range === item ? ' is-active' : ''}`}
                aria-pressed={range === item}
                onClick={() => onRangeChange(item)}
              >
                {t(HOME_TREND_RANGE_LABEL_KEYS[item])}
              </button>
            ))}
          </div>
        </div>

        <div className="vb-scroll-stack">
          {quotaOnly ? (
            <div className="vb-empty-state">
              <span>{t('home.modelsView.quotaOnlyEmpty')}</span>
            </div>
          ) : ready && models.length > 0 ? (
            models.map((model, idx) => {
              const isTopOne = idx === 0;
              const widthPct = Math.max(0, Math.min(100, (model.tokens / topTokens) * 100));
              const hitStr =
                model.cacheHitRate != null
                  ? ` · ${t('home.modelsView.hit', { percent: (model.cacheHitRate * 100).toFixed(1) })}${
                      model.cacheHitQuality === 'partial'
                        ? model.cacheCoveragePct != null
                          ? t('home.modelsView.coverageTag', { percent: model.cacheCoveragePct })
                          : t('home.modelsView.partialTag')
                        : ''
                    }`
                  : '';
              return (
                <div
                  key={model.key}
                  className={`vb-model-leader-row${isTopOne ? ' is-top-one' : ''}`}
                >
                  <div className="vb-hatched-bar-top">
                    <div className="vb-model-name-wrap">
                      <span className={`vb-model-rank${isTopOne ? ' is-top-one' : ''}`} aria-hidden="true">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span className="vb-model-name-mono" title={model.name}>
                        {model.name}
                      </span>
                      <span className="vb-model-src-tag">
                        {shortProviderTag(model.providerName)}
                      </span>
                    </div>
                    <span className="vb-hatched-bar-val">
                      {formatVibeTokens(model.tokens, locale)}
                    </span>
                  </div>

                  <div className="vb-hatched-track">
                    <div
                      className={`vb-hatched-fill${isTopOne ? ' is-accent' : ''}`}
                      style={{ transform: `scaleX(${Math.max(0, Math.min(100, widthPct)) / 100})` }}
                    />
                  </div>

                  <div className="vb-hatched-bar-sub">
                    <span>
                      {t('home.modelsView.input', { tokens: formatVibeTokens(model.inputTokens, locale) })}
                      {model.cachedTokens > 0
                        ? ` · ${t('home.modelsView.cache', { tokens: formatVibeTokens(model.cachedTokens, locale) })}`
                        : ''}
                      {hitStr}
                    </span>
                    <span>
                      {t('home.modelsView.requests', { count: model.requests.toLocaleString('en-US') })}
                      {model.priced
                        ? ` · ${formatUsd(model.costUSD)}${model.partialPriced ? t('home.modelsView.partialCostTag') : ''}`
                        : ''}
                    </span>
                  </div>
                </div>
              );
            })
          ) : (
            <div className="vb-empty-state">
              <span>{snapshot.loading ? t('home.modelsView.loading') : t('home.modelsView.emptyModels')}</span>
            </div>
          )}
        </div>
      </article>
    </section>
  );
};
