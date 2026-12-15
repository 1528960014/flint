import { memo } from 'react';
import { Button, Popover, PopoverContent, PopoverTrigger } from '@/ui';
import { contextMeter, type ContextUsage } from '@/domains/chat-engine/contextUsage';

export const ContextCapsule = memo(function ContextCapsule({ usage, modelLimit }: { usage: ContextUsage | null; modelLimit?: number }) {
  const { used, limit, percent } = contextMeter(usage, modelLimit);
  const cachePercent = usage && !usage.inputUnknown && usage.inputTokens > 0 && usage.cachedTokens !== undefined ?
    Math.round(100 * usage.cachedTokens / usage.inputTokens) : undefined;
  return <Popover>
    <PopoverTrigger render={<Button size="sm" variant="ghost" />} aria-label="上下文占用"
      title={`输入：${usage && !usage.inputUnknown ? usage.inputTokens : '未报告'} · 缓存命中：${usage?.cachedTokens ?? '未报告'}`}
      className="gap-1.5 text-xs">
      上下文 <span className="font-mono">{percent !== undefined ? (usage?.estimated ? '≈' : '') + percent + '%' : '—'}</span>
      {percent !== undefined && <meter aria-label="上下文窗口占用率" min={0} max={100} value={Math.min(100, percent)} className="w-8" />}
    </PopoverTrigger>
    <PopoverContent side="top" align="end" aria-label="上下文详情"><dl className="space-y-1 text-xs">
      {[
        ['输入 Tokens', usage && !usage.inputUnknown ? usage.inputTokens : '未报告'],
        ['缓存命中 Tokens', usage?.cachedTokens ?? '未报告'], [usage?.estimated ? '估算占用' : '上下文占用', used ?? '未报告'],
        ['上下文窗口', limit || '未报告'],
      ].map(([name, value]) => <div key={name} className="flex justify-between gap-5"><dt className="text-text-muted">{name}</dt><dd className="font-mono">{value}</dd></div>)}
      {cachePercent !== undefined && <div className="mt-1 flex items-center justify-between gap-3">
        <dt>输入缓存命中率</dt><dd className="flex items-center gap-1"><meter aria-label="输入缓存命中率" className="w-12" min={0} max={100} value={Math.min(100, cachePercent)} />{cachePercent}%</dd>
      </div>}
    </dl></PopoverContent>
  </Popover>;
});
