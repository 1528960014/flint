import { reportOrchestrationError } from '@/domains/stores/orchestrationStore';
import { openSparkWindow, supportsSparkWindows } from './sparkWindows';
import { PackageImport } from './PackageImport';
import { SparkAvatar } from './SparkAvatar';
import { SparkDialogs } from './SparkDialogs';
import { SparkRunner } from './SparkRunner';
import { useRuntimeJournal } from './useRuntimeJournal';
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
import { ToggleGroup, ToggleGroupItem, Card, Badge,
  Button,
  EmptyState, LayoutList, MotionProvider, Skeleton,
  Input,
} from '@/ui';
import type { SparkStatusFilter } from './types';

export interface SparkRuntimeGridProps {
  sparks: readonly SparkItemView[];
  loading?: boolean;
  failed?: boolean;
  activePipSparkId: string | null;
  pipCorner: HostWindowCorner;
  onChanged: () => Promise<void>;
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
  loading = false, failed = false,
  activePipSparkId,
  pipCorner,
  onStart,
  onChanged,
  onStop,
  onOpenPip,
  onSnapPip,
  onClosePip,
  onOpenPreview,
}: SparkRuntimeGridProps) {
  const pipAvailable = supportsSparkWindows();
  const [runner,setRunner] = useState<string|null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [filter, setFilter] = useState<SparkStatusFilter>('all');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [detailSparkId, setDetailSparkId] = useState<string | null>(null);
  const lines = useRuntimeJournal(detailSparkId);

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
    setActionError('');
    try {
      await fn();
    } catch (error) {
      setActionError(String(error));
      reportOrchestrationError(error);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <PackageImport onChanged={onChanged} />
      {sparks.filter(s=>s.sparkId===runner && s.status==='running').map(s=><SparkRunner key={s.sparkId} id={s.sparkId}
        name={s.name} onClose={()=>setRunner(null)}/> )}
      {actionError && !deleteId && <p role="alert" className="text-xs text-danger">{actionError}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative min-w-0 basis-48 flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-text-muted" />
          <Input
            aria-label="搜索Spark"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索Spark名称或说明…"
            className="pl-8"
          />
        </div>

        <ToggleGroup aria-label="筛选Spark" value={[filter]} className="flex-wrap"
          onValueChange={([next]) => { if (next) setFilter(next as SparkStatusFilter); }}>
          {([
            ['all', '全部'],
            ['running', '运行中'],
            ['idle', '空闲'],
            ['pinned', '已置顶'],
          ] as const).map(([value, label]) => (
            <ToggleGroupItem key={value} value={value} className="text-xs">{label}</ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      {activePipSparkId ? (
        <Card variant="outlined"
          data-testid="active-pip-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-accent/40 bg-accent/5 px-3.5 py-2.5"
        >
          <div className="flex items-center gap-2 text-xs">
            <PictureInPicture2 className="h-4 w-4 text-accent" />
            <span className="font-medium text-text">
              独立PiP浮窗已开启：{activePipSpark?.name ?? activePipSparkId}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {CORNERS.map(c => (
              <Button
                key={c.id}
                size="sm"
                variant={pipCorner === c.id ? 'secondary' : 'ghost'}
                onClick={() => void onSnapPip(c.id).catch(reportOrchestrationError)}
              >
                贴边·{c.label}
              </Button>
            ))}
            <Button size="sm" variant="danger" onClick={() => void onClosePip().catch(reportOrchestrationError)}>
              <X className="h-3.5 w-3.5" />
              关闭PiP
            </Button>
          </div>
        </Card>
      ) : null}

      {loading && !sparks.length && <div aria-busy="true" className="grid gap-4 sm:grid-cols-2">
        <Skeleton className="h-40" /><Skeleton className="h-40" />
      </div>}
      {!filtered.length && !loading && !failed && <EmptyState
        kind={sparks.length ? 'no-match' : 'initial'} icon={<Sparkles size={20} />}
        title={sparks.length ? '没有匹配的Spark' : '还没有Spark'}
        description={sparks.length ? '清除筛选，查看全部应用。' : '导入一个Spark包，在这里运行或查看源码。'}
        action={sparks.length ? <Button size="sm" onClick={() => { setQuery(''); setFilter('all'); }}>清除筛选</Button> : undefined}
      />}
      {!!sparks.length && <MotionProvider features="max">
        <LayoutList data-testid="sparks-runtime-grid" aria-label="Spark应用"
          className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-4"
          itemClassName="min-w-0" items={filtered} getKey={spark => spark.sparkId} renderItem={spark => {
            const isRunning = spark.status === 'running';
            const isBusy = busyId !== null;
            const pipOpen = activePipSparkId === spark.sparkId;
            return (
              <Card render={<article />} variant="outlined"
                data-spark-card={spark.sparkId}
                className="flex h-full flex-col justify-between gap-3 p-4 transition-colors hover:border-control-hover"
              >
                <div className="space-y-1.5">
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailSparkId(spark.sparkId)}
                      className="flint-focus min-w-0 rounded text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5">
                        <SparkAvatar name={spark.name} icon={spark.icon} />
                        <h3 className="min-w-0 break-words text-body font-semibold text-text hover:text-accent">
                          {spark.name}
                        </h3>
                        {spark.pinned ? <Pin className="h-3 w-3 shrink-0 text-accent" /> : null}
                      </div>
                    </button>
                    <Badge tone={spark.status === 'error' ? 'danger' : isRunning ? 'success' : 'neutral'} className="shrink-0">
                      {spark.status === 'error' ? 'Worker状态不可用' : isRunning ? '运行中' : '空闲'}
                    </Badge>
                  </div>

                  <p className="line-clamp-2 text-xs text-text-muted">
                    {spark.description || '轻量独立桌面微应用（spark:// 沙箱运行）'}
                  </p>

                  <div className="flex flex-wrap gap-1.5 text-meta text-text-muted">
                    <Badge className="font-mono">{spark.sparkId}</Badge>
                    {spark.version ? (
                      <Badge>v{spark.version}</Badge>
                    ) : null}
                    {pipOpen ? (
                      <Badge tone="accent">PiP中</Badge>
                    ) : null}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 border-t-[length:var(--flint-hairline)] border-border pt-2.5">
                  {isRunning ? (
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={isBusy}
                      onClick={() => void runAction(spark.sparkId, () => onStop(spark.sparkId))}
                    >
                      <Square className="h-3 w-3" />
                      停止Worker
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={isBusy || Boolean(spark.workerDisabledReason) || spark.status === 'error'}
                      title={spark.workerDisabledReason}
                      onClick={() => void runAction(spark.sparkId, () => onStart(spark.sparkId))}
                    >
                      <Play className="h-3 w-3" />
                      运行Worker
                    </Button>
                  )}

                  <Button
                    size="sm"
                    variant={pipOpen ? 'secondary' : 'primary'}
                    disabled={isBusy || !pipAvailable}
                    title={pipAvailable ? undefined : '需要支持加载回执的Electron窗口宿主'}
                    onClick={() =>
                      void runAction(spark.sparkId, () =>
                        pipOpen ? onClosePip() : onOpenPip(spark.sparkId),
                      )
                    }
                  >
                    <PictureInPicture2 className="h-3.5 w-3.5" />
                    {pipOpen ? '关闭浮窗' : '启动应用 · 独立PiP'}
                  </Button>

                  <Button size="sm" variant="secondary" disabled={isBusy || !pipAvailable}
                    onClick={() => void runAction(spark.sparkId, () => openSparkWindow(spark.sparkId, spark.name, 'window'))}>
                    <ExternalLink className="h-3.5 w-3.5" />独立窗口
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setDetailSparkId(spark.sparkId)}>源码 / 日志</Button>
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
              </Card>
            );
          }} />
      </MotionProvider>}

      <SparkDialogs
        detailSpark={detailSpark}
        deleteId={deleteId}
        activePipSparkId={activePipSparkId}
        busyId={busyId}
        pipAvailable={pipAvailable}
        actionError={actionError}
        lines={lines}
        onCloseDetail={() => setDetailSparkId(null)}
        onRunInWorkbench={sparkId => { setRunner(sparkId); setDetailSparkId(null); }}
        onRequestDelete={sparkId => { setActionError(''); setDeleteId(sparkId); setDetailSparkId(null); }}
        onCloseDelete={() => setDeleteId(null)}
        onOpenPip={onOpenPip}
        onClosePip={onClosePip}
        onChanged={onChanged}
        runAction={runAction}
      />
    </div>
  );
}
