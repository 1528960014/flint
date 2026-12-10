import { bound, chartLabel, fields, formatNumber, metricValue, number, pointer, text, toneClass, type Fields } from './cardData';

type Style = 'bar' | 'column' | 'line' | 'donut' | 'stacked';
const limit = { bar: 12, column: 24, line: 120, donut: 6, stacked: 6 } satisfies Record<Style, number>;
const palette = ['text-accent', 'text-info', 'text-success', 'text-warning', 'text-text-muted', 'text-danger'];
interface Point { label: string; value: number; hint: string; tone?: unknown }

function readPoints(template: Fields, data: unknown, style: Style): Point[] {
  const rows = bound(template, 'items', 'itemsPath', data);
  if (!Array.isArray(rows)) return [];
  const labels = pointer(data, template.labelsPath);
  const points = rows.flatMap((row, i): Point[] => {
    const obj = fields(row);
    const dynamic = template.itemsPath !== undefined;
    const key = (field: string, fallback: string) => dynamic ? text(template[field]) || fallback : fallback;
    const value = number(Array.isArray(row) ? row[1] : typeof row === 'object' ? obj[key('valueKey', 'value')] : row);
    if (value === null) return [];
    const label: unknown = (Array.isArray(row) ? row[0] : obj[key('labelKey', 'label')]) ?? (Array.isArray(labels) ? labels[i] : null);
    return [{
      label: chartLabel(typeof label === 'number' || typeof label === 'string' ? String(label) : String(i + 1), template.labelFormat),
      value: style === 'line' ? value : Math.max(0, value),
      hint: text(obj[key('hintKey', 'hint')]), tone: obj.tone,
    }];
  });
  if (style === 'line') return points.slice(-limit.line);
  if ((style === 'donut' || style === 'stacked') && points.length > limit[style]) {
    const end = limit[style] - 1;
    return [...points.slice(0, end), { label: '其他', value: points.slice(end).reduce((sum, p) => sum + p.value, 0), hint: '' }];
  }
  return points.slice(0, limit[style]);
}

function LinePlot({ points }: { points: Point[] }) {
  const values = points.map(p => p.value);
  const min = Math.min(...values), max = Math.max(...values);
  const coordinates = values.map((v, i) => {
    const x = values.length === 1 ? 50 : 2 + 96 * i / (values.length - 1);
    const y = min === max ? 20 : 38 - 36 * ((v / 2 - min / 2) / (max / 2 - min / 2));
    return [x, y] as const;
  });
  return <svg data-slot="desktop-card-line" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true"
    className="h-20 w-full text-accent">
    {coordinates.length === 1 ? <circle cx="50" cy="20" r="2" fill="currentColor" /> :
      <polyline points={coordinates.map(p => p.join(',')).join(' ')} fill="none" stroke="currentColor"
        strokeWidth="2" vectorEffect="non-scaling-stroke" />}
  </svg>;
}

function Shares({ points, scale, donut }: { points: Point[]; scale: number; donut: boolean }) {
  let start = 0;
  return <svg data-slot="desktop-card-shares" aria-hidden="true" viewBox={donut ? '0 0 40 40' : '0 0 100 4'}
    preserveAspectRatio={donut ? 'xMidYMid meet' : 'none'} className={donut ? 'mx-auto size-20' : 'h-3 w-full rounded bg-border'}>
    {donut && <circle cx="20" cy="20" r="16" fill="none" className="text-border" stroke="currentColor" strokeWidth="6" />}
    {points.map((point, i) => {
      const offset = start;
      const length = scale > 0 ? 100 * (point.value / scale) : 0;
      start += length;
      const color = toneClass(point.tone, palette[i % palette.length]);
      if (!length) return null;
      return donut ? <circle key={i} cx="20" cy="20" r="16" pathLength="100" transform="rotate(-90 20 20)"
        className={color} fill="none" stroke="currentColor" strokeWidth="6"
        strokeDasharray={length + ' ' + (100 - length)} strokeDashoffset={-offset} /> :
        <rect key={i} className={color} x={offset} y="0" width={length} height="4" fill="currentColor" />;
    })}
  </svg>;
}

export function CardChart({ template, data }: { template: Fields; data: unknown }) {
  const style = template.chart;
  if (typeof style !== 'string' || !Object.hasOwn(limit, style)) return <p>不支持此图表类型</p>;
  const points = readPoints(template, data, style as Style);
  if (!points.length) return <p>暂无图表数据</p>;
  const amount = (value: number) => metricValue(template, value, 'number');
  const sum = points.reduce((s, p) => s + p.value, 0);
  const total = number(bound(template, 'total', 'totalPath', data)) ?? 0;
  const shares = style === 'donut' || style === 'stacked';
  const scale = Math.max(0, total, shares ? sum : Math.max(...points.map(p => p.value)));
  const fraction = (v: number) => scale > 0 ? Math.min(1, v / scale) : 0;
  const legend = shares && total > sum ? [...points, { label: text(template.remainderLabel) || '剩余', value: total - sum, hint: '', tone: 'neutral' }] : points;
  const values = <dl data-slot="desktop-card-chart-values" className="space-y-1 text-xs">
    {legend.map((p, i) => <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2">
      <dt className="break-words">{p.label}</dt>
      <dd className="tabular-nums">{amount(p.value)}{shares && ' · ' + formatNumber(fraction(p.value), { style: 'percent' })}</dd>
      {style === 'bar' && <div aria-hidden="true" className="col-span-2 h-1 rounded bg-border">
        <div className={'h-full rounded bg-current ' + toneClass(p.tone, 'text-accent')} style={{ width: fraction(p.value) * 100 + '%' }} />
      </div>}
      {p.hint && <dd className="col-span-2 break-words text-text-muted">{p.hint}</dd>}
    </div>)}
  </dl>;
  return <figure data-slot="desktop-card-chart" data-chart={style} aria-label={text(template.caption) || '图表'} className="space-y-2">
    {text(template.caption) && <figcaption className="text-sm">{text(template.caption)}</figcaption>}
    {style === 'line' && <LinePlot points={points} />}
    {style === 'column' && <svg data-slot="desktop-card-columns" viewBox={'0 0 ' + points.length * 8 + ' 40'}
      preserveAspectRatio="none" aria-hidden="true" className="h-20 w-full">
      {points.map((p, i) => <rect key={i} x={i * 8 + 1} y={40 - fraction(p.value) * 40} width="6" height={fraction(p.value) * 40}
        fill="currentColor" className={toneClass(p.tone, 'text-accent')} />)}
    </svg>}
    {shares && <Shares points={points} scale={scale} donut={style === 'donut'} />}
    {style === 'line' ? <details data-slot="desktop-card-chart-detail">
      <summary className="flint-focus cursor-pointer text-sm">最新：{amount(points[points.length - 1]!.value)} · 查看数据</summary>
      {values}
    </details> : values}
  </figure>;
}
