import { useId, useMemo, useRef, useState } from 'react';
import { BookOpen, Download, Filter, Orbit, RefreshCw, X } from 'lucide-react';
import { ToggleGroup, ToggleGroupItem, Badge, Button, EmptyState, ErrorCard, Skeleton } from '@/ui';
import { useWorkspaceStore } from '@/domains/stores/workspaceStore';
import { spaceThemeStyle } from '@/tokens';
import { Heatmap, Pulse } from './ActivityCharts';
import { AssistantGallery, FlowPanel } from './FlowPanel';
import { OverviewMetrics } from './OverviewMetrics';
import { deviceTimeZone, rangeStartDate } from './calendar';
import { exact, localStamp, rangeLabel } from './format';
import type { AssistantIdentity, RangeDays } from './ledger';
import { downloadPoster } from './snapshot';
import { topology, type ChannelNode } from './topology';
import { useHomeTelemetry } from './useHomeTelemetry';
import './home.css';

export interface HomeSceneProps {
  /** An inactive retained tab must not maintain any live ledger readers. */
  isActive?: boolean;
  /** IANA zone; defaults to the device's local calendar. */
  timeZone?: string;
}
const ranges = [7, 30, 90, 365] as const;

export function HomeScene({ isActive = true, timeZone }: HomeSceneProps = {}) {
  return isActive ? <Overview timeZone={timeZone} /> : null;
}

function Overview({ timeZone: requestedZone }: { timeZone?: string }) {
  const titleId = useId();
  const owner = useRef<HTMLElement>(null);
  const [days, setDays] = useState<RangeDays>(30);
  const [assistant, setAssistant] = useState<AssistantIdentity | null>(null);
  const space = useWorkspaceStore(state => {
    const id = assistant?.workspaceId ?? assistant?.id ?? state.activeWorkspaceId;
    return id ? state.workspacesById[id] : undefined;
  });
  const [channel, setChannel] = useState<Pick<ChannelNode, 'id' | 'name'> | null>(null);
  const timeZone = useMemo(() => requestedZone ?? deviceTimeZone(), [requestedZone]);
  const { period, year, activity, calendar, roster, catalog, refresh, eventsDegraded } = useHomeTelemetry(days, timeZone, {
    assistantId: assistant?.id, workspaceId: assistant?.workspaceId, channelKey: channel?.id,
  });
  const stats = period?.value?.stats;
  const graph = useMemo(() => stats ? topology(stats, roster?.value ?? [], assistant?.id) : null, [stats, roster, assistant?.id]);
  const asOf = period?.value && localStamp(period.value.request.end, timeZone);
  const today = asOf?.slice(0, 10);
  const selected = Boolean(assistant || channel);
  const catalogNote = assistant?.workspaceId ?
    (catalog?.error ? '所选工作区会话目录不可用' : catalog?.value != null ?
      '该工作区已发布会话：' + exact(catalog.value) + '（不限日期）' : '正在读取会话目录…') : undefined;
  const onAssistant = (a: AssistantIdentity) => setAssistant(prev => prev?.id === a.id ? null : a);
  const onChannel = (c: ChannelNode) => setChannel(prev => prev?.id === c.id ? null : c);
  const clear = () => { setAssistant(null); setChannel(null); };
  const save = () => {
    if (stats && owner.current && asOf) downloadPoster({
      stats, days, timeZone, asOf, streak: activity?.streak,
      selection: [assistant?.name, channel?.name].filter(Boolean).join(' → ') || '全部账本',
    }, owner.current);
  };

  return (
    <section data-scene="home" ref={owner} style={spaceThemeStyle(assistant?.workspaceId ?? assistant?.id ?? space?.id, space?.metadata?.spaceColor)} className="flint-space flint-space-canvas flint-home" aria-labelledby={titleId}>
      <div className="home-page">
        <header className="home-mast">
          <div className="relative flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="home-eyebrow flex items-center gap-2"><Orbit size={15} /> FLINT / PERSONAL OVERVIEW</div>
              <h1 id={titleId} className="home-title">个人概览</h1>
              <p className="text-control leading-relaxed text-text-muted">按本地日期汇总用量，点击助理或渠道查看明细。</p>
            </div>
            <div className="flex items-center gap-1.5">
              <Button size="icon" variant="ghost" aria-label="刷新账本" title="刷新账本" onClick={refresh}><RefreshCw size={15} /></Button>
              <Button size="sm" variant="secondary" onClick={save} disabled={!stats}><Download size={14} />导出快照</Button>
            </div>
          </div>
          <div className="relative mt-5 flex flex-wrap items-center justify-between gap-3">
            <ToggleGroup aria-label="账本时间范围" className="max-w-full flex-wrap" value={[String(days)]}
              onValueChange={values => {
                const next = ranges.find(r => String(r) === values[0]);
                if (next) setDays(next);
              }}>
              {ranges.map(d => <ToggleGroupItem key={d} className="min-w-11 text-label" value={String(d)} data-range={d}
                title={d === 365 ? '最近365个本地日期' : '最近' + d + '个本地日期'}>{rangeLabel(d)}</ToggleGroupItem>)}
            </ToggleGroup>
            <Badge icon={<span className="block size-1.5 rounded-full bg-accent" />} className="font-mono tabular-nums">{today ? rangeStartDate(days, today) + ' — ' + today : '账本时间窗'} · {timeZone}</Badge>
          </div>
        </header>

        {selected && <div className="home-filters" aria-label="当前筛选">
          <Filter size={14} aria-hidden /><span>筛选</span>
          {assistant && <button type="button" onClick={() => setAssistant(null)} aria-label={'移除助理筛选：' + assistant.name}>
            {assistant.name}<X size={12} /></button>}
          {channel && <button type="button" onClick={() => setChannel(null)} aria-label={'移除渠道筛选：' + channel.name}>
            {channel.name}<X size={12} /></button>}
          <Button size="sm" variant="ghost" onClick={clear}>清除筛选</Button>
        </div>}

        {eventsDegraded && <p className="home-notice" role="status">部分实时通知不可用，可手动刷新账本。</p>}
        {period?.error ? <ErrorCard title="区间账本不可用" detail={period.error}
          action={<Button size="sm" onClick={refresh}>重试</Button>} /> : <>
          <OverviewMetrics key={JSON.stringify([assistant?.id, channel?.id])} stats={stats} activity={activity} days={days} />
          {!stats && <p role="status" className="text-label text-text-muted">正在读取用量账本…</p>}
          {stats && <>
            {stats.totalRequests === 0 && <EmptyState kind={selected ? 'no-match' : 'initial'} icon={<BookOpen size={20} />}
              title={selected ? '筛选范围内没有用量记录' : '这个区间还没有用量记录'}
              description={selected ? '可移除筛选，或选择更长的时间范围。' : '第一笔请求入账后，此页会自动更新。'}
              className="py-5" />}
            {!!stats.unknownUsageRequests && <p role="note" className="home-notice">
              {exact(stats.unknownUsageRequests)}次请求未报告用量。图表和费用仅包含已知Tokens。
            </p>}
          </>}
            <div className="home-charts">
              <Heatmap calendar={calendar} days={days} notice={year?.error ?? (!year ? '正在读取全年账本…' : undefined)} />
              {stats ? <Pulse hours={stats.hourOfDay} /> : <Skeleton className="h-48" />}
            </div>
            {stats && graph ? <><div className="home-network">
              <AssistantGallery assistants={graph.assistants} total={stats.totalTokens} assistantId={assistant?.id}
                rosterFailed={!!roster?.error} catalogNote={catalogNote} onAssistant={onAssistant} />
              <FlowPanel data={graph} total={stats.totalTokens} routesAvailable={!!stats.byAssistantChannel}
                assistantId={assistant?.id} channelId={channel?.id} onAssistant={onAssistant} onChannel={onChannel} />
            </div>
            <footer className="home-footer">
              <span>FLINT / TOKEN LEDGER</span><span>读取于{asOf} · {timeZone}</span>
            </footer></> : <div className="home-network"><Skeleton className="h-52" /><Skeleton className="h-52" /></div>}
          </>}
      </div>
    </section>
  );
}
