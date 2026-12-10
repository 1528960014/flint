import { useEffect, useState } from 'react';
import { Badge, Progress, cn } from '@/ui/primitives';
import type { DesktopCardRecord } from '@/domains/desktop-surfaces/cards';
import { bound, cardData, display, fields, formatDate, formatNumber, metricTone, metricValue,
  number, text, toneClass, type Fields } from './cardData';
import { CardChecklist, type ChecklistProps } from './CardChecklist';
import { CardChart } from './CardChart';
import { CustomCardFrame } from './CustomCardFrame';

function Countdown({ template }: { template: Fields }) {
  const target = number(template.targetAtMs);
  const start = number(template.startedAtMs);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (target === null) return;
    let timer: number | undefined;
    function tick() {
      window.clearTimeout(timer);
      if (document.hidden || target === null) return;
      const time = Date.now();
      setNow(time);
      const remaining = target - time;
      // Only this visible, running clock ticks; stop at expiry, blur-to-tray
      // (document.hidden), or unmount. No polling of the host.
      if (remaining > 0) timer = window.setTimeout(tick, remaining % 1000 || 1000);
    }
    tick();
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', tick); };
  }, [target]);
  if (target === null) return <p>未提供有效的到期时间</p>;
  const seconds = Math.max(0, Math.ceil((target - now) / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3600) % 24;
  const clock = (hours || days ? [hours] : []).concat(Math.floor(seconds / 60) % 60, seconds % 60)
    .map(n => String(n).padStart(2, '0')).join(':');
  return <div data-slot="desktop-card-countdown" className="space-y-2">
    {seconds > 0 ? <p role="timer" aria-label="剩余时间" className="text-xl font-semibold tabular-nums">
      {days > 0 && days + ' 天 '}{clock}
    </p> : <p role="status" className="text-xl font-semibold">时间已到</p>}
    {text(template.message) && <p>{text(template.message)}</p>}
    {seconds > 0 && start !== null && start < target && <Progress aria-label="倒计时进度"
      value={Math.max(0, Math.min(100, (now - start) / (target - start) * 100))} />}
    <p className="text-xs text-text-muted">到期：{formatDate(target)}</p>
  </div>;
}

function CardProgress({ template, data }: { template: Fields; data: unknown }) {
  const value = number(bound(template, 'value', 'valuePath', data));
  const maxValue = number(bound(template, 'max', 'maxPath', data));
  const max = maxValue !== null && maxValue > 0 ? maxValue : 100;
  const clamped = value === null ? null : Math.max(0, Math.min(max, value));
  const status = bound(template, 'status', 'statusPath', data);
  return <div data-slot="desktop-card-progress" className="space-y-2">
    <p className="flex flex-wrap items-baseline justify-between gap-2 tabular-nums">
      <strong className="text-xl">{clamped === null ? '—' : formatNumber(clamped / max, { style: 'percent' })}</strong>
      {value !== null && <span className="text-xs text-text-muted">{formatNumber(value)} / {formatNumber(max)}</span>}
    </p>
    <Progress value={clamped} max={max} aria-label="进度" />
    {status != null && <p className="text-sm">{display(status)}</p>}
  </div>;
}

function Metrics({ template, data }: { template: Fields; data: unknown }) {
  const items = Array.isArray(template.items) ? template.items.slice(0, 12).map(fields).filter(i => text(i.label)) : [];
  if (!items.length) return <p>暂无指标</p>;
  return <dl data-slot="desktop-card-metrics" className={cn('grid gap-2', template.layout === 'grid' && 'grid-cols-2')}>
    {items.map((item, i) => {
      const value = bound(item, 'value', 'path', data);
      const hint = bound(item, 'hint', 'hintPath', data) ?? item.hint;
      return <div key={i} className="min-w-0 break-words">
        <dt className="text-xs text-text-muted">{text(item.label)}</dt>
        <dd className={cn('tabular-nums', toneClass(metricTone(item, value)), item.emphasis === true && 'text-lg font-semibold')}>
          {metricValue(item, value)}
        </dd>
        {hint != null && hint !== '' && <dd className="text-xs text-text-muted">{display(hint)}</dd>}
      </div>;
    })}
  </dl>;
}

function CronSnapshot({ template, data }: { template: Fields; data: unknown }) {
  // Only a projection already carried by THIS card, never a job list/get.
  // Accept a direct projection or { cronJob: projection } in the data slot.
  const envelope = fields(data);
  const job = fields(envelope.cronJob ?? data);
  const id = text(template.jobId);
  if (!id || (job.id ?? job.jobId) !== id || typeof job.enabled !== 'boolean') {
    return <p data-slot="desktop-card-cron-empty" className="text-text-muted">
      暂无匹配的定时任务快照{id && ' · ' + id}
    </p>;
  }
  const state = fields(job.state ?? job);
  const status = text(state.lastRunStatus);
  const statuses: Record<string, string> = { ok: '成功', error: '失败', running: '运行中', queued: '排队中', cancelled: '已取消' };
  const lastRun = state.lastRunFinishedAtMs ?? state.lastRunStartedAtMs;
  return <section data-slot="desktop-card-cron" aria-label="定时任务快照" className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <strong>{text(job.name) || id}</strong><Badge tone={job.enabled ? 'success' : 'neutral'}>{job.enabled ? '已启用' : '已暂停'}</Badge>
    </div>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
      <dt className="text-text-muted">下次运行</dt><dd>{job.enabled ? formatDate(state.nextRunAtMs ?? state.retryAtMs) : '—'}</dd>
      <dt className="text-text-muted">上次运行</dt><dd>
        {Object.hasOwn(statuses, status) ? statuses[status] : status || '无记录'}{lastRun != null && ' · ' + formatDate(lastRun)}
      </dd>
    </dl>
  </section>;
}

interface CardBodyProps extends Omit<ChecklistProps, 'template'> { card: DesktopCardRecord }
export function CardBody({ card, disabled, onToggle }: CardBodyProps) {
  const template = fields(card.template);
  const data = cardData(card);
  switch (template.kind) {
    case 'note': return <p data-slot="desktop-card-note" className="whitespace-pre-wrap break-words">{text(template.text) || '空便签'}</p>;
    case 'countdown': return <Countdown template={template} />;
    case 'checklist': return <CardChecklist template={template} disabled={disabled} onToggle={onToggle} />;
    case 'progress': return <CardProgress template={template} data={data} />;
    case 'metrics': return <Metrics template={template} data={data} />;
    case 'chart': return <CardChart template={template} data={data} />;
    case 'cronJob': return <CronSnapshot template={template} data={data} />;
    case 'custom': return text(template.html) ? <CustomCardFrame key={card.id} id={card.id} html={text(template.html)} data={data} title={card.title}
      subtitle={card.subtitle} error={card.lastData?.error} /> : <p>暂无自定义内容</p>;
    default: return <p className="text-text-muted">不支持此卡片模板</p>;
  }
}
