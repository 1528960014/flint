import { useMemo, useState } from 'react';
import {
  ExternalLink,
  PictureInPicture2,
  Pin,
  Play,
  Search,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { HostWindowCorner } from '@/daemon-sdk/types/common';
import type { ContentRef } from '@/domains/contracts/layout';
import type { SparkItemView } from '@/domains/stores/orchestrationStore';
import {
  Button,
  cn,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  EmptyState,
  Input,
} from '@/ui';
import type { SparkStatusFilter } from './types';

export interface SparkRuntimeGridProps {
  sparks: readonly SparkItemView[];
  activePipSparkId: string | null;
  pipCorner: HostWindowCorner;
  onStart: (sparkId: string) => Promise<void>;
  onStop: (sparkId: string) => Promise<void>;
  onOpenPip: (sparkId: string) => Promise<void>;
  onSnapPip: (corner: HostWindowCorner) => Promise<void>;
  onClosePip: () => Promise<void>;
  onOpenPreview?: (contentRef: ContentRef) => void;
}

const CORNERS: ReadonlyArray<{ id: HostWindowCorner; label: string }> = [
  { id: 'tl', label: '左上' },
  { id: 'tr', label: '右上' },
  { id: 'bl', label: '左下' },
  { id: 'br', label: '右下' },
];

export function SparkRuntimeGrid({
  sparks,
  activePipSparkId,
  pipCorner,
  onStart,
  onStop,
  onOpenPip,
  onSnapPip,
  onClosePip,
  onOpenPreview,
}: SparkRuntimeGridProps) {
  const [filter, setFilter] = useState<SparkStatusFilter>('all');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detailSparkId, setDetailSparkId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sparks.filter(sp => {
      if (filter === 'running' && sp.status !== 'running') return false;
      if (filter === 'idle' && sp.status !== 'idle') return false;
      if (filter === 'pinned' && !sp.pinned) return false;
      if (!q) return true;
      return (
        sp.name.toLowerCase().includes(q) ||
        sp.description.toLowerCase().includes(q) ||
        sp.sparkId.toLowerCase().includes(q)
      );
    });
  }, [sparks, filter, query]);

  const activePipSpark = useMemo(
    () => (activePipSparkId ? sparks.find(s => s.sparkId === activePipSparkId) ?? null : null),
    [sparks, activePipSparkId],
  );

  const detailSpark = useMemo(
    () => (detailSparkId ? sparks.find(s => s.sparkId === detailSparkId) ?? null : null),
    [sparks, detailSparkId],
  );

  const runAction = async (id: string, fn: () => Promise<void>) => {
    setBusyId(id);
    try {
      await fn();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-text-muted" />
          <Input
            aria-label="搜索 Spark"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索 Spark 名称或说明…"
            className="pl-8"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {([
            ['all', '全部'],
            ['running', '运行中'],
            ['idle', '空闲'],
            ['pinned', '已置顶'],
          ] as const).map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={filter === value ? 'secondary' : 'ghost'}
              onClick={() => setFilter(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>

      {activePipSparkId ? (
        <div
          data-testid="active-pip-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/40 bg-accent/10 px-3.5 py-2.5"
        >
          <div className="flex items-center gap-2 text-xs">
            <PictureInPicture2 className="h-4 w-4 text-accent" />
            <span className="font-medium text-text">
              独立 PiP 浮窗已开启：{activePipSpark?.name ?? activePipSparkId}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {CORNERS.map(c => (
              <Button
                key={c.id}
                size="sm"
                variant={pipCorner === c.id ? 'secondary' : 'ghost'}
                onClick={() => void onSnapPip(c.id)}
              >
                贴边·{c.label}
              </Button>
            ))}
            <Button size="sm" variant="danger" onClick={() => void onClosePip()}>
              <X className="h-3.5 w-3.5" />
              关闭 PiP
            </Button>
          </div>
        </div>
      ) : null}

      {filtered.length === 0 ? (
        <EmptyState
          icon={<Sparkles className="h-6 w-6" />}
          title="没有匹配的 Spark"
          description="当前筛选条件下未发现 Spark 应用，请切换筛选条件或刷新列表。"
        />
      ) : (
        <div
          data-testid="sparks-runtime-grid"
          className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
        >
          {filtered.map(spark => {
            const isRunning = spark.status === 'running';
            const isBusy = busyId === spark.sparkId;
            return (
              <article
                key={spark.sparkId}
                data-spark-card={spark.sparkId}
                className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-surface p-3.5 transition-colors hover:border-border-strong"
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailSparkId(spark.sparkId)}
                      className="min-w-0 text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className={cn(
                            'h-2 w-2 shrink-0 rounded-full',
                            isRunning ? 'bg-success' : 'bg-text-muted/50',
                          )}
                        />
                        <h3 className="truncate text-sm font-semibold text-text hover:text-accent">
                          {spark.name}
                        </h3>
                        {spark.pinned ? <Pin className="h-3 w-3 shrink-0 text-accent" /> : null}
                      </div>
                    </button>
                    <span
                      className={cn(
                        'shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-medium',
                        isRunning
                          ? 'border-success/35 bg-success/15 text-success'
                          : 'border-border bg-canvas text-text-muted',
                      )}
                    >
                      {isRunning ? '运行中' : '空闲'}
                    </span>
                  </div>

                  <p className="line-clamp-2 text-xs text-text-muted">
                    {spark.description || '轻量独立桌面微应用（spark:// 沙箱运行）'}
                  </p>

                  <div className="flex flex-wrap gap-1.5 text-[10px] text-text-muted">
                    <span className="rounded bg-canvas px-1.5 py-0.5 font-mono">{spark.sparkId}</span>
                    {spark.version ? (
                      <span className="rounded bg-canvas px-1.5 py-0.5">v{spark.version}</span>
                    ) : null}
                    {spark.pipOpen ? (
                      <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">PiP 中</span>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2.5">
                  {isRunning ? (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={isBusy}
                      onClick={() => void runAction(spark.sparkId, () => onStop(spark.sparkId))}
                    >
                      <Square className="h-3 w-3" />
                      停止
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={isBusy}
                      onClick={() => void runAction(spark.sparkId, () => onStart(spark.sparkId))}
                    >
                      <Play className="h-3 w-3" />
                      运行
                    </Button>
                  )}

                  <Button
                    size="sm"
                    variant={spark.pipOpen ? 'secondary' : 'ghost'}
                    disabled={isBusy}
                    onClick={() =>
                      void runAction(spark.sparkId, () =>
                        spark.pipOpen ? onClosePip() : onOpenPip(spark.sparkId),
                      )
                    }
                  >
                    <PictureInPicture2 className="h-3.5 w-3.5" />
                    {spark.pipOpen ? '关闭浮窗' : '独立 PiP'}
                  </Button>

                  {onOpenPreview ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`在工作台预览 ${spark.name}`}
                      onClick={() => onOpenPreview({ kind: 'spark', sparkId: spark.sparkId })}
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </Button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Dialog open={Boolean(detailSpark)} onOpenChange={open => !open && setDetailSparkId(null)}>
        <DialogContent className="p-5 space-y-3">
          {detailSpark ? (
            <>
              <DialogTitle>{detailSpark.name}</DialogTitle>
              <DialogDescription>
                ID: {detailSpark.sparkId}
                {detailSpark.version ? ` · v${detailSpark.version}` : ''}
                {detailSpark.origin ? ` · 来源 ${detailSpark.origin}` : ''}
              </DialogDescription>
              <p className="rounded-lg border border-border bg-surface p-3 text-xs text-text">
                {detailSpark.description || '无附加描述'}
              </p>
              <div className="flex justify-end gap-2">
                <DialogClose render={<Button size="sm" variant="ghost">关闭</Button>} />
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    void onOpenPip(detailSpark.sparkId);
                    setDetailSparkId(null);
                  }}
                >
                  <PictureInPicture2 className="h-3.5 w-3.5" />
                  打开 PiP 浮窗
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
