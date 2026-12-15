import { Card, Skeleton, Progress, ProgressTrack, ProgressIndicator } from '@/ui';
import { MetricReading } from './MetricReading';
import { Coins, Fingerprint, Flame, Layers3 } from 'lucide-react';
import type { Ledger, RangeDays } from './ledger';
import type { CalendarSummary } from './calendar';
import { cacheSummary, priceSummary } from './pricing';
import { compact, exact, metricFormats } from './format';

type Activity = Pick<CalendarSummary, 'activeDays' | 'longest' | 'streak'>;
function metrics(stats: Ledger, activity: Activity | null, days: RangeDays) {
  const main = stats.mainTokens != null && stats.mainTokens <= stats.totalTokens ? stats.mainTokens : null;
  const cache = cacheSummary(stats);
  const cost = priceSummary(stats);
  const share = (n: number | null) => n != null && stats.totalTokens > 0 ? n / stats.totalTokens : null;
  return [
    { id: 'tokens', title: '总Tokens', icon: Layers3, value: stats.totalTokens, format: metricFormats.compact, detail: exact(stats.totalTokens), ratio: share(main),
      line: '主代理' + compact(main) + ' · 子代理' + compact(main === null ? null : stats.totalTokens - main),
      note: exact(stats.totalRequests) + '次请求' + (stats.totalSessions != null ? ' / ' + exact(stats.totalSessions) + '个会话' : '') },
    { id: 'streak', title: '连续活跃', icon: Flame, value: activity?.streak ?? null, format: metricFormats.days, unit: '天', ratio: activity ? activity.activeDays / days : null,
      line: '区间最长' + exact(activity?.longest) + '天',
      note: activity ? '区间内共' + exact(activity.activeDays) + '个用量活跃日' : '主机未提供完整日分布' },
    { id: 'cache', title: '缓存命中率', icon: Fingerprint, value: cache.hit, format: metricFormats.percent, ratio: cache.hit,
      line: 'Fresh ' + compact(cache.fresh) + ' · 命中' + compact(stats.totalCachedTokens),
      note: cache.hit === null ? '没有可计算命中率的输入回执' : '仅含已报告缓存的输入' +
        (cache.unknown ? ' / 未报告' + compact(cache.unknown) : '') },
    { id: 'cost', title: '估算费用', icon: Coins, value: cost.usd, format: metricFormats.usd, unit: cost.usd !== null ? 'USD' : '', ratio: share(cost.priced),
      line: '已知订阅' + compact(cost.subscription) + ' · 未定价' + compact(cost.unpriced),
      note: '订阅不折算，参考价不等于账单' },
  ];
}

// Keep the four semantic cards (and their reading actors) across a pending
// period. While waiting there is no old amount, ratio or helper copy on screen.
// Null on a completed receipt still means unknown, never a synthetic zero.
const pendingCards = [
  {id:'tokens', title:'总Tokens', icon:Layers3, format:metricFormats.compact},
  {id:'streak', title:'连续活跃', icon:Flame, format:metricFormats.days},
  {id:'cache', title:'缓存命中率', icon:Fingerprint, format:metricFormats.percent},
  {id:'cost', title:'估算费用', icon:Coins, format:metricFormats.usd},
].map(meta => ({...meta, value:null, detail:undefined, unit:undefined, ratio:null, line:'', note:''}));

export function OverviewMetrics({ stats, activity, days }: { stats?: Ledger; activity: Activity | null; days: RangeDays }) {
  const cards = stats ? metrics(stats, activity, days) : pendingCards;
  return (
    <dl className="home-metrics" aria-label="区间指标" aria-busy={!stats}>
      {cards.map(({ id, title, icon: Icon, value, format, detail, unit, line, note, ratio }) => (
        <Card key={id} variant="outlined" className="home-metric" data-metric={id}>
          <dt className="flex items-center justify-between text-xs font-semibold text-text-muted">
            <span>{title}</span>
            <span aria-hidden className="grid size-7 place-items-center rounded-lg bg-hover-wash">
              <Icon size={15} />
            </span>
          </dt>
          <dd className="home-metric-value" title={detail}>
            <span hidden={!stats}>{id === 'cost' && value !== null && value > 0 && value < .0001
              ? '<$0.0001' : <MetricReading value={value} format={format} pending={!stats} />}{unit && <small>{unit}</small>}</span>
            {!stats && <Skeleton className="h-8 w-20" />}
          </dd>
          {stats ? <><dd className="text-label font-medium text-text">{line}</dd>
            <dd className="mt-1 text-meta text-text-muted">{note}</dd></>
            : <dd><Skeleton className="h-4 w-2/3" /></dd>}
          {ratio != null && <dd aria-hidden className="mt-3"><Progress value={100 * ratio} aria-label={title}>
            <ProgressTrack className="h-1 bg-border"><ProgressIndicator className="bg-[var(--metric-tone)]" /></ProgressTrack>
          </Progress></dd>}
        </Card>
      ))}
    </dl>
  );
}
