import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { canUseDesktopVoice, type VoiceCatalogResponse, type VoiceDomain, type VoiceDownloadSource,
  type VoiceInputConfig, type VoiceLocalModelStatus, type VoicePreparationState } from '@/domains/desktop-surfaces/voice/settings';
import { EmptyState, ErrorCard } from '@/ui/feedback';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Button, NativeSelect, Progress } from '@/ui/primitives';

export interface SettingsModelsProps {
  sdk: VoiceDomain;
  config: VoiceInputConfig;
  disabled: boolean;
  onModelChange(id: string): void;
  onSourceChange(source: VoiceDownloadSource): void;
}
type Action = 'prepare' | 'cancel' | 'remove';
type Operation = { action: Action; id: string };
type Run = (action: Action, id: string, source: VoiceDownloadSource) => Promise<void>;
const phases: Record<VoicePreparationState['phase'], string> = {
  unprepared: '未准备', downloading: '下载中', verifying: '校验中', ready: '已就绪', failed: '准备失败', cancelled: '已取消',
};
const sources: Record<VoiceDownloadSource, string> = { auto: '自动选择', official: '官方源', mirror: '镜像源' };
const active = (p: VoicePreparationState) => p.phase === 'downloading' || p.phase === 'verifying';
const confirmed = (action: Action, id: string, catalog: VoiceCatalogResponse) => {
  const state = catalog.models.find(m => m.id === id)?.preparation;
  if (!state) return false;
  if (action === 'remove') return state.phase === 'unprepared' && state.completedBytes === 0;
  if (action === 'cancel') return state.phase === 'cancelled';
  return catalog.supported && (active(state) || (state.phase === 'ready' && catalog.runtimeReady));
};

function useModelCatalog(sdk: VoiceDomain) {
  const [catalog, setCatalog] = useState<VoiceCatalogResponse | null>(null);
  const [command, setCommand] = useState<Operation | null>(null);
  const [reading, setReading] = useState(true);
  const [readFailed, setReadFailed] = useState(false);
  const [eventsUnavailable, setEventsUnavailable] = useState(false);
  const [receipt, setReceipt] = useState<{ text: string; error: boolean } | null>(null);
  const session = useRef<{ reload(): void; run: Run } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let current: VoiceCatalogResponse | null = null;
    let pending: Map<string, VoicePreparationState> | null = null;
    let working: Operation | null = null;
    let invalidated = false;
    setCatalog(null);
    setReadFailed(false);
    setEventsUnavailable(false);
    setCommand(null);
    setReceipt(null);

    function publish(next: VoiceCatalogResponse) { current = next; setCatalog(next); }
    async function read() {
      if (signal.aborted) return;
      // Subscribe before listing. Bytes received while this read is in flight
      // may be newer than its snapshot. Never let an older read win.
      const updates = pending = new Map<string, VoicePreparationState>();
      setReading(true);
      try {
        const raw = await sdk.getCatalog(signal);
        if (signal.aborted || pending !== updates) return;
        publish(updates.size ? { ...raw, models: raw.models.map(model => {
          const preparation = updates.get(model.id);
          return preparation ? { ...model, preparation } : model;
        }) } : raw);
        setReadFailed(false);
        return raw;
      } catch {
        if (!signal.aborted && pending === updates) setReadFailed(true);
      } finally {
        if (!signal.aborted && pending === updates) { pending = null; setReading(false); }
      }
    }
    function reload() {
      if (signal.aborted) return;
      if (working) { invalidated = true; return; }
      setReceipt(null);
      void read();
    }
    const run: Run = async (action, id, source) => {
      // Progress can arrive before the start RPC reply. Allow a real active
      // transfer to be cancelled; ignore the superseded start acknowledgment.
      const interrupt = action === 'cancel' && working?.action === 'prepare' && working.id === id &&
        current?.models.some(m => m.id === id && active(m.preparation));
      if ((working && !interrupt) || signal.aborted || !canUseDesktopVoice()) {
        if (action === 'remove') throw new Error('操作不可用，请重读目录。');
        if (!signal.aborted && !working) setReceipt({ error: true, text: '操作不可用，请检查桌面主窗口。' });
        return;
      }
      const op = working = { action, id };
      const ownsRequest = () => !signal.aborted && working === op;
      setCommand(op);
      setReceipt(null);
      let accepted = true;
      try {
        if (action === 'prepare') await sdk.prepareModel(id, source, signal);
        else if (action === 'cancel') await sdk.cancelDownload(id, signal);
        else await sdk.removeModel(id, signal);
      } catch { accepted = false; }
      if (!ownsRequest()) return;
      let raw: VoiceCatalogResponse | undefined;
      do { invalidated = false; raw = await read(); } while (invalidated && ownsRequest());
      if (!ownsRequest()) return;
      working = null;
      setCommand(null);
      if (!accepted || !raw || !current || !confirmed(action, id, raw) || !confirmed(action, id, current)) {
        const text = !raw ? '未能回读模型目录，无法确认操作结果。' : '操作未获确认，请检查目录中的实际状态。';
        // If the catalog dropped a row, its dialog is gone. Retain its
        // warning here; otherwise AlertDialog owns the removal error.
        if (action !== 'remove' || !current?.models.some(m => m.id === id)) setReceipt({ error: true, text });
        if (action === 'remove') throw new Error(text);
      } else {
        const item = raw.models.find(m => m.id === id)!;
        setReceipt({ error: false, text: '目录回读：' + item.name + ' · ' + phases[item.preparation.phase] });
      }
    };
    session.current = { run, reload };
    let off: (() => void) | undefined;
    try {
      off = sdk.onPreparationProgress(({ modelId, preparation }) => {
        if (signal.aborted) return;
        // A terminal event invalidates the directory (including runtimeReady).
        // Do not promote it to an installation or deletion receipt.
        if (!active(preparation)) { reload(); return; }
        pending?.set(modelId, preparation);
        if (current) publish({ ...current, models: current.models.map(m =>
          m.id === modelId ? { ...m, preparation } : m) });
      });
    } catch { setEventsUnavailable(true); }
    reload();
    return () => { controller.abort(); session.current = null; off?.(); };
  }, [sdk]);

  const run: Run = async (action, id, source) => {
    if (session.current) return session.current.run(action, id, source);
    if (action === 'remove') throw new Error('操作不可用。');
  };
  return { catalog, command, reading, readFailed, receipt, eventsUnavailable, run, reload: () => session.current?.reload() };
}

function RemoveModel({ name, disabled, onConfirm, fallback }: {
  name: string; disabled: boolean; onConfirm(): Promise<void>; fallback: RefObject<HTMLHeadingElement | null>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return <AlertDialog>
    <AlertDialogTrigger ref={trigger} disabled={disabled} aria-label={'移除「' + name + '」'} render={<Button variant="danger" size="sm" />}>
      移除
    </AlertDialogTrigger>
    <AlertDialogContent className="space-y-3 p-4" finalFocus={() => trigger.current && !trigger.current.disabled ? trigger.current : fallback.current}>
      <AlertDialogTitle>移除「{name}」？</AlertDialogTitle>
      <AlertDialogDescription>将删除此模型的本地文件。再次使用前需要重新下载。</AlertDialogDescription>
      <div className="flex flex-wrap justify-end gap-2">
        <AlertDialogCancel>保留模型</AlertDialogCancel>
        <AlertDialogAction disabled={disabled} onConfirm={onConfirm}>确认移除</AlertDialogAction>
      </div>
    </AlertDialogContent>
  </AlertDialog>;
}

const bytes = (n: number) => n < 1024 ? n + ' B' : n < 1024 ** 2 ? (n / 1024).toFixed(1) + ' KiB' : (n / 1024 ** 2).toFixed(1) + ' MiB';

function ModelRow({ model, runtimeReady, disabled, run }: {
  model: VoiceLocalModelStatus; runtimeReady: boolean; disabled: boolean; run(action: Action): Promise<void>;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const p = model.preparation;
  const downloading = active(p);
  const ready = p.phase === 'ready' && runtimeReady;
  const canRemove = !downloading && (p.phase === 'ready' || p.completedBytes > 0);
  return <li data-slot="voice-model-row" className="min-w-0 space-y-2 py-3">
    <h4 ref={heading} tabIndex={-1} className="flint-focus break-words text-sm font-semibold">{model.name}</h4>
    {model.description && <p className="break-words text-sm text-text-muted">{model.description}</p>}
    <p className="break-words text-xs text-text-muted">
      {model.engine} · {model.languages.join(' / ')} · {bytes(model.downloadBytes)}{model.ramHint && ' · ' + model.ramHint}
    </p>
    <p data-slot="voice-model-state" className="text-sm">
      {p.phase === 'ready' && !runtimeReady ? '模型已就绪，运行时未就绪' : phases[p.phase]}
      {p.step === 'runtime' && ' · 运行时'}{p.step === 'model' && ' · 模型文件'}
    </p>
    {p.phase === 'failed' && <p className="text-xs text-text-muted">请检查网络和磁盘空间，或切换下载来源后重试。</p>}
    {downloading && <div className="grid gap-1">
      <Progress aria-label={model.name + ' 下载进度'} value={p.totalBytes ? Math.min(p.completedBytes, p.totalBytes) : null} max={p.totalBytes || 100} />
      <span className="text-xs text-text-muted">{bytes(p.completedBytes)} / {p.totalBytes ? bytes(p.totalBytes) : '大小未知'}</span>
    </div>}
    <div className="flex flex-wrap gap-2">
      {downloading ? <Button size="sm" aria-label={'取消下载「' + model.name + '」'} disabled={disabled}
        onClick={() => void run('cancel')}>取消下载</Button> :
        <Button size="sm" aria-label={'下载「' + model.name + '」'} disabled={disabled || ready}
          onClick={() => void run('prepare')}>{ready ? '已准备' : '下载模型'}</Button>}
      <RemoveModel name={model.name} disabled={disabled || !canRemove} fallback={heading} onConfirm={() => run('remove')} />
    </div>
  </li>;
}

export function SettingsModels({ sdk, config, disabled, onModelChange, onSourceChange }: SettingsModelsProps) {
  const { catalog, command, reading, readFailed, receipt, eventsUnavailable, run, reload } = useModelCatalog(sdk);
  const heading = useId();
  const unavailable = disabled || reading || readFailed || !catalog?.supported;
  return <section data-slot="voice-settings-models" aria-labelledby={heading} className="min-w-0 space-y-3 border-t border-border pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 id={heading} className="font-semibold">本地模型目录</h3>
      <Button size="sm" onClick={reload} disabled={!!command || reading}>重读目录</Button>
    </div>
    <label className="grid gap-1 text-sm">下载来源
      <NativeSelect value={config.download_source} disabled={disabled || !!command}
        onChange={e => onSourceChange(e.currentTarget.value as VoiceDownloadSource)}>
        {Object.entries(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </NativeSelect>
    </label>
    {eventsUnavailable && <p role="alert" className="text-sm text-danger">无法订阅下载进度，请手动重读目录。</p>}
    {readFailed && <ErrorCard title="模型目录回读失败" detail={catalog ? '下方是上次读取的目录。请重读后再操作。' : '请检查桌面服务后重读。'} />}
    {reading && <p role="status" className="text-sm text-text-muted">正在读取模型目录…</p>}
    {catalog && <>
      {catalog.supported ? <p className="break-words text-xs text-text-muted">
        本地运行时：{catalog.runtimeReady ? '已就绪' : '尚未准备'}{catalog.platformId && ' · ' + catalog.platformId}
      </p> : <p role="status" className="text-sm text-text-muted">此平台不支持本地语音识别。</p>}
      <label className="grid gap-1 text-sm">本地识别模型
        <NativeSelect value={config.model_id} disabled={unavailable || !!command || !catalog.models.length} onChange={e => onModelChange(e.currentTarget.value)}>
          {!catalog.models.some(m => m.id === config.model_id) &&
            <option value={config.model_id}>{config.model_id || '未指定'}（目录中未找到）</option>}
          {catalog.models.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
        </NativeSelect>
      </label>
      {catalog.models.length ? <ul aria-label="本地模型" className="divide-y divide-border">
        {catalog.models.map(m => {
          const interrupt = command?.action === 'prepare' && command.id === m.id && active(m.preparation);
          return <ModelRow key={m.id} model={m} runtimeReady={catalog.runtimeReady} disabled={unavailable || (!!command && !interrupt)}
            run={action => run(action, m.id, config.download_source)} />;
        })}
      </ul> : <EmptyState title="目录中暂无本地模型" />}
    </>}
    {receipt && !readFailed && <p role={receipt.error ? 'alert' : 'status'} className={receipt.error ? 'text-sm text-danger' : 'text-sm text-text-muted'}>
      {receipt.text}
    </p>}
  </section>;
}
