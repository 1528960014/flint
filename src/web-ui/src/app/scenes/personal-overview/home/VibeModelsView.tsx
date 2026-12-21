import React, { useMemo, useState } from 'react';
import { formatUsd, formatVibeTokens, shortKeyHash } from './homeFormat';
import type { HomeTelemetrySnapshot, HomeTimeRange } from './homeTelemetryTypes';
import { shortProviderTag } from './VibeProviderIcons';
import type { VibeProviderQuota } from './useVibeQuotaProviders';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';

export type ModelsSortKey = 'tokens' | 'hit' | 'reqs';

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
  locale,
  quotaContext,
  isVirtualQuotaOnly = false,
  onRefreshQuota,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const [sortKey, setSortKey] = useState<ModelsSortKey>('tokens');
  const [sortDesc, setSortDesc] = useState(true);

  const ready = !snapshot.loading && !snapshot.errorStatus;
  const quotaOnly = isVirtualQuotaOnly || Boolean(snapshot.isQuotaOnly);
  const hasPools = Boolean(
    quotaContext
    && (quotaContext.canDisplayLiveQuota || quotaContext.hasHistoricalQuota)
    && quotaContext.pools.length > 0,
  );

  const models = useMemo(
    () => (quotaOnly ? [] : snapshot.modelsLeaderboard),
    [quotaOnly, snapshot.modelsLeaderboard],
  );

  const sortedModels = useMemo(() => {
    return models.slice().sort((a, b) => {
      const va =
        sortKey === 'hit'
          ? (a.cacheHitRate ?? -1)
          : sortKey === 'reqs'
            ? a.requests
            : a.tokens;
      const vb =
        sortKey === 'hit'
          ? (b.cacheHitRate ?? -1)
          : sortKey === 'reqs'
            ? b.requests
            : b.tokens;
      return sortDesc ? vb - va : va - vb;
    });
  }, [models, sortKey, sortDesc]);

  const maxTokens = useMemo(
    () => Math.max(1, ...models.map((m) => m.tokens)),
    [models],
  );

  // Strictly use active-slice focusTokens/requests/cost/cacheRate (fixes P0-04!)
  const activeSliceChannels = useMemo(
    () => (quotaOnly ? [] : snapshot.channels.filter((ch) => ch.focusTokens > 0)),
    [quotaOnly, snapshot.channels],
  );

  const dupNames = useMemo(() => {
    const map = new Map<string, number>();
    for (const ch of activeSliceChannels) {
      map.set(ch.name, (map.get(ch.name) ?? 0) + 1);
    }
    return map;
  }, [activeSliceChannels]);

  const handleSort = (key: ModelsSortKey) => {
    if (sortKey === key) {
      setSortDesc((d) => !d);
    } else {
      setSortKey(key);
      setSortDesc(true);
    }
  };

  const leadModel = models[0] ?? null;
  const leadSharePct = leadModel && snapshot.focusTotal > 0
    ? Math.round((leadModel.tokens / snapshot.focusTotal) * 100)
    : null;
  const weightedHitLabel =
    ready && snapshot.cacheHitPct != null
      ? `${Number.isInteger(snapshot.cacheHitPct) ? snapshot.cacheHitPct : snapshot.cacheHitPct.toFixed(1)}%`
      : '—';

  const pendingSuffix = t('home.modelsView.pendingSuffix');

  return (
    <section className="vb-models-view" data-testid="flint-home-models-view">
      {/* Top 3 clean summary KPIs matching blueprint */}
      <div className="vb-kpi-3">
        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.modelsView.kpiActiveModels')}</span>
          <div className="vb-kpi-simple-val vb-tabular">
            {ready ? t('home.modelsView.modelsCount', { count: models.length }) : '—'}
          </div>
          <div className="vb-kpi-simple-sub">
            {leadModel && leadSharePct != null
              ? t('home.modelsView.leadModelSub', { model: leadModel.name, percent: leadSharePct })
              : t('home.modelsView.localLedger')}
          </div>
        </article>

        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.modelsView.kpiPeriodTotal')}</span>
          <div className="vb-kpi-simple-val vb-tabular">
            {ready ? formatVibeTokens(snapshot.focusTotal, locale) : '—'}
          </div>
          <div className="vb-kpi-simple-sub">
            {t('home.modelsView.channelsAggSub', { count: activeSliceChannels.length })}
          </div>
        </article>

        <article className="vb-card vb-kpi-simple">
          <span className="vb-card-label">{t('home.modelsView.kpiWeightedHit')}</span>
          <div className="vb-kpi-simple-val vb-tabular">{weightedHitLabel}</div>
          <div className="vb-kpi-simple-sub">
            {ready && snapshot.cacheRead > 0
              ? t('home.modelsView.savedTokensSub', { tokens: formatVibeTokens(snapshot.cacheRead, locale) })
              : snapshot.cacheHitQuality === 'partial'
                ? t('home.modelsView.partialTag')
                : '—'}
          </div>
        </article>
      </div>

      {/* Strictly isolated Official Quota Pools OR Channel Share summary */}
      {hasPools && quotaContext ? (
        <article className="vb-card vb-pools-strip">
          <div className="vb-card-head">
            <h2 className="vb-card-label">
              {quotaContext.canDisplayLiveQuota
                ? t('home.modelsView.titlePools')
                : t('home.modelsView.titleHistoricalPools')}
            </h2>
            <div className="vb-card-head-chips">
              {quotaContext.hasHistoricalQuota ? (
                <span className="vb-status-badge is-warn">
                  {quotaContext.freshness === 'stale_reset_passed'
                    ? t('home.modelsView.resetPassedBadge')
                    : quotaContext.freshness === 'stale_ttl'
                      ? t('home.modelsView.staleBadge')
                      : t('home.modelsView.cachedBadge')}
                </span>
              ) : quotaContext.planLabel ? (
                <span className="vb-status-badge is-accent">{quotaContext.planLabel}</span>
              ) : null}
              <button
                type="button"
                className="vb-ghost-btn is-compact"
                disabled={quotaContext.refreshing}
                onClick={onRefreshQuota}
              >
                {quotaContext.refreshing ? t('home.modelsView.refreshing') : quotaContext.engineBadge}
              </button>
            </div>
          </div>

          <div className="vb-pool-grid">
            {quotaContext.pools.map((pool) => (
              <div className="vb-pool-item" key={pool.id}>
                <div className="vb-pool-item-head">
                  <span className="vb-pool-item-title">{pool.name.toUpperCase()}</span>
                  <span className="vb-pool-item-sub">{pool.shortName}</span>
                </div>
                {pool.weekly ? (
                  <div className="vb-pool-bar-row">
                    <span>{t('home.modelsView.weeklyQuota')}{pool.weekly.resetPassed ? pendingSuffix : ''}</span>
                    <div className="vb-thin-track">
                      <div
                        className="vb-thin-fill"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, pool.weekly.remainingPercent / 100))})` }}
                      />
                    </div>
                    <strong className="vb-tabular">{pool.weekly.remainingPercent.toFixed(1)}%</strong>
                  </div>
                ) : null}
                {pool.fiveHour ? (
                  <div className="vb-pool-bar-row">
                    <span>{t('home.modelsView.fiveHourQuota')}{pool.fiveHour.resetPassed ? pendingSuffix : ''}</span>
                    <div className="vb-thin-track">
                      <div
                        className="vb-thin-fill is-muted"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, pool.fiveHour.remainingPercent / 100))})` }}
                      />
                    </div>
                    <strong className="vb-tabular">{pool.fiveHour.remainingPercent.toFixed(1)}%</strong>
                  </div>
                ) : null}
                {pool.otherWindows.map((win) => (
                  <div className="vb-pool-bar-row" key={win.id}>
                    <span>{win.name}{win.resetPassed ? pendingSuffix : ''}</span>
                    <div className="vb-thin-track">
                      <div
                        className="vb-thin-fill is-muted"
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, win.remainingPercent / 100))})` }}
                      />
                    </div>
                    <strong className="vb-tabular">{win.remainingPercent.toFixed(1)}%</strong>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </article>
      ) : ready && activeSliceChannels.length > 0 ? (
        <article className="vb-card vb-pools-strip">
          <div className="vb-card-head">
            <h2 className="vb-card-label">{t('home.modelsView.titleChannels')}</h2>
            <span className="vb-link-subtle is-static">
              {snapshot.focusLabel
                ? t('home.modelsView.filterScope', { label: snapshot.focusLabel })
                : t('home.modelsView.localLedger')}
            </span>
          </div>
          <div className="vb-pool-grid">
            {activeSliceChannels.slice(0, 6).map((ch) => {
              const denom = snapshot.focusTotal > 0 ? snapshot.focusTotal : ch.focusTokens;
              const pct = denom > 0 ? (ch.focusTokens / denom) * 100 : 0;
              const displayName =
                (dupNames.get(ch.name) ?? 0) > 1
                  ? `${ch.name} (${ch.globalPrimaryModel || shortKeyHash(ch.key)})`
                  : ch.name;
              return (
                <div className="vb-pool-item" key={ch.key}>
                  <div className="vb-pool-item-head">
                    <span className="vb-pool-item-title">{displayName}</span>
                    <span className="vb-pool-item-sub vb-tabular">
                      {formatVibeTokens(ch.focusTokens, locale)} · {pct.toFixed(1)}%
                    </span>
                  </div>
                  <div className="vb-thin-track">
                    <div
                      className="vb-thin-fill"
                      style={{ transform: `scaleX(${Math.max(0, Math.min(1, pct / 100))})` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </article>
      ) : null}

      {/* Sortable Model Usage Details Table */}
      <section className="vb-card vb-table-card">
        <div className="vb-table-head-bar">
          <h2 className="vb-card-label">{t('home.modelsView.tableTitle')}</h2>
          <span className="vb-link-subtle is-static">{t('home.modelsView.sortHint')}</span>
        </div>

        {quotaOnly ? (
          <div className="vb-table-empty">{t('home.modelsView.quotaOnlyEmpty')}</div>
        ) : !ready ? (
          <div className="vb-table-empty">{t('home.modelsView.loading')}</div>
        ) : sortedModels.length === 0 ? (
          <div className="vb-table-empty">{t('home.modelsView.emptyModels')}</div>
        ) : (
          <div className="vb-table-scroll">
            <table className="vb-models-table" data-testid="flint-home-models-table">
              <thead>
                <tr>
                  <th>{t('home.modelsView.colModel')}</th>
                  <th>{t('home.modelsView.colProvider')}</th>
                  <th
                    className={`is-num is-sortable${sortKey === 'tokens' ? ' is-sorted' : ''}`}
                    aria-sort={sortKey === 'tokens' ? (sortDesc ? 'descending' : 'ascending') : 'none'}
                  >
                    <button
                      type="button"
                      className="vb-sort-btn"
                      data-testid="flint-home-sort-tokens"
                      onClick={() => handleSort('tokens')}
                    >
                      {t('home.modelsView.colTotal')}
                      {sortKey === 'tokens' ? (sortDesc ? ' ↓' : ' ↑') : ''}
                    </button>
                  </th>
                  <th className="is-num">{t('home.modelsView.colInput')}</th>
                  <th className="is-num">{t('home.modelsView.colCacheRead')}</th>
                  <th
                    className={`is-num is-sortable${sortKey === 'hit' ? ' is-sorted' : ''}`}
                    aria-sort={sortKey === 'hit' ? (sortDesc ? 'descending' : 'ascending') : 'none'}
                  >
                    <button
                      type="button"
                      className="vb-sort-btn"
                      data-testid="flint-home-sort-hit"
                      onClick={() => handleSort('hit')}
                    >
                      {t('home.modelsView.colHitRate')}
                      {sortKey === 'hit' ? (sortDesc ? ' ↓' : ' ↑') : ''}
                    </button>
                  </th>
                  <th
                    className={`is-num is-sortable${sortKey === 'reqs' ? ' is-sorted' : ''}`}
                    aria-sort={sortKey === 'reqs' ? (sortDesc ? 'descending' : 'ascending') : 'none'}
                  >
                    <button
                      type="button"
                      className="vb-sort-btn"
                      data-testid="flint-home-sort-reqs"
                      onClick={() => handleSort('reqs')}
                    >
                      {t('home.modelsView.colRequests')}
                      {sortKey === 'reqs' ? (sortDesc ? ' ↓' : ' ↑') : ''}
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                {sortedModels.map((m, idx) => {
                  const pctWidth = Math.max(2, Math.min(100, (m.tokens / maxTokens) * 100));
                  const hitPct = m.cacheHitRate != null ? m.cacheHitRate * 100 : null;
                  return (
                    <tr key={m.key}>
                      <td>
                        <div className="vb-tbl-model-cell">
                          <span className="vb-tbl-rank">{String(idx + 1).padStart(2, '0')}</span>
                          <span className="vb-tbl-name" title={m.name}>{m.name}</span>
                        </div>
                      </td>
                      <td>
                        <span className="vb-tbl-provider">
                          <span className="vb-tbl-pdot" aria-hidden="true" />
                          <span>{shortProviderTag(m.providerName)}</span>
                        </span>
                      </td>
                      <td className="is-num">
                        <div className="vb-tbl-share-cell">
                          <div className="vb-tbl-share-bar" aria-hidden="true">
                            <div
                              className="vb-tbl-share-fill"
                              style={{ transform: `scaleX(${pctWidth / 100})` }}
                            />
                          </div>
                          <span className="vb-tbl-total-val">{formatVibeTokens(m.tokens, locale)}</span>
                        </div>
                      </td>
                      <td className="is-num">{formatVibeTokens(m.inputTokens, locale)}</td>
                      <td className="is-num">{formatVibeTokens(m.cachedTokens, locale)}</td>
                      <td className="is-num">
                        {hitPct != null ? (
                          <span className="vb-tbl-hit">
                            <span className={`vb-tbl-hit-dot${hitPct < 70 ? ' is-mid' : ''}`} aria-hidden="true" />
                            <span>
                              {hitPct.toFixed(1)}%
                              {m.cacheHitQuality === 'partial' ? t('home.modelsView.partialTag') : ''}
                            </span>
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="is-num">
                        <span>{m.requests.toLocaleString('en-US')}</span>
                        {m.priced ? (
                          <span className="vb-tbl-cost">
                            {' '}· {formatUsd(m.costUSD)}{m.partialPriced ? t('home.modelsView.partialCostTag') : ''}
                          </span>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
};
