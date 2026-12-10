import { Card, Tooltip, TooltipProvider } from '@/ui';
import { memo, useMemo, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { rangeStartDate, type CalendarSummary } from './calendar';
import { exact, hourLabel } from './format';
import type { RangeDays } from './ledger';
import { PanelHeading } from './PanelHeading';

const CELL = 12, LEFT = 22;
const HEAT = ['var(--flint-border)', ...[28, 50, 74, 100].map(n =>
  'color-mix(in srgb, var(--flint-accent) ' + n + '%, var(--flint-surface))')];

function navigate(event: KeyboardEvent<SVGSVGElement | HTMLDivElement>, index: number, last: number, step: number, set: (i: number) => void) {
  let next: number;
  switch (event.key) {
    case 'ArrowLeft': next = index - step; break;
    case 'ArrowRight': next = index + step; break;
    case 'ArrowUp': next = index - 1; break;
    case 'ArrowDown': next = index + 1; break;
    case 'Home': next = 0; break;
    case 'End': next = last; break;
    default: return;
  }
  event.preventDefault();
  set(Math.min(last, Math.max(0, next)));
}

const HeatCells = memo(function HeatCells({ calendar, onPoint }: {
  calendar: CalendarSummary; onPoint: (i: number) => void;
}) {
  const cells = calendar.days;
  // One delegated target for the whole chart. The common Tooltip and output
  // already expose the date/amount; a second native title (and wrapper) per
  // square needlessly added hundreds of nodes to each navigation away from Home.
  function point(target: EventTarget) {
    if (!(target instanceof Element)) return;
    const slot = target.getAttribute('data-index');
    if (slot !== null && cells[+slot]?.tokens != null) onPoint(+slot);
  }
  return <g onPointerOver={event => point(event.target)} onClick={event => point(event.target)}>
    {cells.map((cell, i) => {
      const week = Math.floor(i / 7);
      if (!cell.date.endsWith('-01') || week >= 51) return null;
      return <text key={cell.date} x={LEFT + week * CELL} y={10} className="home-axis-text">{Number(cell.date.slice(5, 7))}月</text>;
    })}
    {cells.map((cell, i) => {
      const level = !cell.tokens ? 0 : Math.ceil(4 * Math.sqrt(cell.tokens / calendar.maxTokens));
      return <rect key={cell.date} data-index={i} data-date={cell.date}
        x={LEFT + Math.floor(i / 7) * CELL} y={20 + (i % 7) * CELL}
        width={9.5} height={9.5} rx={2.2} fill={cell.tokens === null ? 'none' : HEAT[level]}
        stroke={cell.tokens === null ? 'var(--flint-border)' : 'none'} strokeWidth={.7} />;
    })}
  </g>;
});

export const Heatmap = memo(function Heatmap({ calendar, days, notice }: { calendar: CalendarSummary | null; days: RangeDays; notice?: string }) {
  const [pointed, setPointed] = useState<number | null>(null);
  const cells = calendar?.days ?? [];
  const today = cells.findIndex(cell => cell.date === calendar?.today);
  const index = Math.max(0, Math.min(pointed ?? today, today));
  const active = cells[index];
  const label = active ? active.date + ' · ' + exact(active.tokens) + ' Tokens' : '';
  const from = calendar ? rangeStartDate(days, calendar.today) : '';
  // One noninteractive outline path for the range, not 364 reconciled cells
  // every time the user changes the window or moves the cursor.
  const rangeOutline = useMemo(() => days === 365 ? '' : calendar?.days.flatMap((day, i) =>
    day.tokens !== null && day.date >= from ? ['M' + (LEFT + Math.floor(i / 7) * CELL) + ' ' +
      (20 + (i % 7) * CELL) + 'h9.5v9.5h-9.5Z'] : []).join(' '), [calendar, days, from]);
  return (
    <Card render={<section />} variant="outlined" className="home-panel">
      <PanelHeading index="01" label="ACTIVITY ATLAS" title="52周贡献热力图" aside="按本地日期 · 周一开列" />
      {calendar ? <>
        <TooltipProvider delay={0}><Tooltip side="top" className="flint-space-glass font-mono tabular-nums" content={label}>
          <div className="home-heat-scroll flint-focus-inset" dir="rtl" tabIndex={0} role="img"
            aria-label={'每日用量，方向键查看。' + label}
            onKeyDown={e => navigate(e, index, today, 7, i => {
              setPointed(i);
              e.currentTarget.querySelector('[data-date="' + cells[i]?.date + '"]')?.scrollIntoView?.({block:'nearest', inline:'nearest'});
            })}>
          <svg direction="ltr" viewBox="0 0 648 110" aria-hidden="true" className="home-heat-svg">
            {['一', '三', '五', '日'].map((day, i) => (
              <text key={day} x={4} y={28 + i * 2 * CELL} className="home-axis-text">{day}</text>
            ))}
            <HeatCells calendar={calendar} onPoint={setPointed} />
            {rangeOutline && <path aria-hidden pointerEvents="none" d={rangeOutline} fill="none" stroke="var(--flint-control-edge)" strokeWidth={.7} />}
            <rect aria-hidden pointerEvents="none" className="home-heat-cursor"
              x={LEFT + Math.floor(index / 7) * CELL} y={20 + (index % 7) * CELL} width={9.5} height={9.5} rx={2.2} />
          </svg>
          </div>
        </Tooltip></TooltipProvider>
        <div className="home-chart-foot">
          <output className="font-mono text-text">{label}</output>
          <div aria-hidden className="inline-flex items-center gap-1">少{HEAT.map(fill =>
            <i key={fill} className="size-2.5 rounded-xs" style={{ backgroundColor: fill }} />)}多</div>
        </div>
        <p className="mt-2 text-meta text-text-muted">全年视图随助理、渠道联动；描边标出所选区间。</p>
      </> : <p className="home-chart-notice" role="status">{notice ?? '主机未提供可核对的逐日用量。'}</p>}
    </Card>
  );
});

export function Pulse({ hours }: { hours?: number[] }) {
  const [pointed, setPointed] = useState<number | null>(null);
  const peak = hours ? Math.max(...hours) : 0;
  const peakHour = hours?.indexOf(peak) ?? -1;
  const index = pointed ?? Math.max(0, peakHour);
  const label = hours ? hourLabel(index) + ' · ' + exact(hours[index]) + ' Tokens' : '';
  return (
    <Card render={<section />} variant="outlined" className="home-panel">
      <PanelHeading index="02" label="CIRCADIAN PULSE" title="24小时活跃脉冲" aside="区间内按当地小时叠加" />
      {hours ? <>
        <svg className="home-pulse-svg" viewBox="0 0 312 110" role="img" tabIndex={0}
          aria-label={'逐小时用量，方向键查看。' + label} onKeyDown={e => navigate(e, index, 23, 1, setPointed)}>
          {[14, 48, 82].map(y => <path key={y} d={'M0 ' + y + ' h312'} stroke="var(--flint-border)" strokeDasharray="2 4" />)}
          {hours.map((n, h) => {
            const height = peak && n ? Math.max(1, 70 * n / peak) : 0;
            return <g key={h} onPointerEnter={() => setPointed(h)} onClick={() => setPointed(h)} data-hour={h}>
              <title>{hourLabel(h)} · {exact(n)} Tokens</title>
              <rect x={h * 13} y={7} width={13} height={77} fill="transparent" />
              <rect x={h * 13 + 2} y={82 - height} width={9} height={height} rx={2}
                fill={h === index ? 'var(--flint-accent)' : 'var(--flint-info)'} />
              {h % 6 === 0 && <text x={h * 13 + 2} y={101} className="home-axis-text">{hourLabel(h)}</text>}
            </g>;
          })}
        </svg>
        <div className="home-chart-foot">
          <output className="font-mono text-text">{label}</output>
          <span>{peak > 0 ? '峰值 ' + hourLabel(peakHour) : '暂无脉冲'}</span>
        </div>
      </> : <p className="home-chart-notice">主机未提供完整的小时分布。</p>}
    </Card>
  );
}
