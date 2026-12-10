import { Upload } from 'lucide-react';
import { useRef } from 'react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
  Button, Progress,
} from '@/ui/primitives';
import type { RemoteFileTransferControls } from './RemoteFileTransferState';

interface RemoteFileTransferPanelProps {
  controls: RemoteFileTransferControls;
  available: boolean;
  directory: string | null;
}

export function RemoteFileTransferPanel({ controls, directory, available }: RemoteFileTransferPanelProps) {
  const { view, busy, cancel, pick } = controls;
  const trigger = useRef<HTMLButtonElement>(null);
  const transferring = view.phase === 'running' || view.phase === 'stopping';
  const bytes = view.total > 0 ? `${view.bytes} / ${view.total} B` : `${view.bytes} B · 总量未知`;
  return <div data-slot="remote-file-transfers" className="grid gap-2 border-t border-border pt-3">
    <div className="flex flex-wrap items-center gap-2">
      <Button ref={trigger} size="sm" disabled={!available || !directory || busy}
        onClick={() => directory && void pick('upload', directory)}>
        <Upload className="size-3.5" aria-hidden />上传文件
      </Button>
      <span className="text-xs text-text-muted">{available
        ? '单文件传输。关闭视图或切换工作区会请求停止，不会撤回已完成的写入。'
        : '上传和下载不可用：需要工作区、文件选择器，以及宿主的进度和取消支持。'}</span>
    </div>
    {transferring && view.request && <div className="grid gap-1">
      <span className="break-all text-xs text-text-muted">{view.request.direction === 'upload' ? '上传至' : '下载自'} {view.request.remotePath} · {bytes}</span>
      <Progress aria-label="文件传输进度" aria-valuetext={bytes}
        value={view.total > 0 ? view.bytes : null} max={view.total || 100} />
    </div>}
    {view.notice && <p className="text-sm text-text" role={view.error ? 'alert' : 'status'}>{view.notice}</p>}
    {(transferring || view.phase === 'picking') && <Button size="sm" className="justify-self-start"
      disabled={view.phase === 'stopping'} onClick={() => void cancel()}>
      {view.phase === 'picking' ? '放弃选择' : '请求停止传输'}
    </Button>}
    <AlertDialog open={view.phase === 'confirming'} onOpenChange={open => {
      if (!open && view.phase === 'confirming') void cancel();
    }}>
      <AlertDialogContent className="grid gap-3 p-4" finalFocus={trigger}>
        <AlertDialogTitle>写入远端文件？</AlertDialogTitle>
        <AlertDialogDescription>目的位置如有同名文件将被替换。取消不能恢复已经替换的文件。</AlertDialogDescription>
        {view.request && <dl className="grid gap-1 break-all text-sm">
          <dt className="text-text-muted">控制设备上的文件</dt><dd>{view.request.localPath}</dd>
          <dt className="text-text-muted">远端目的位置 · {view.request.connectionId}</dt><dd>{view.request.remotePath}</dd>
        </dl>}
        <div className="flex justify-end gap-2"><AlertDialogCancel>取消上传</AlertDialogCancel>
          <AlertDialogAction closeOnSuccess={false} onConfirm={controls.confirmUpload}>确认上传</AlertDialogAction>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
