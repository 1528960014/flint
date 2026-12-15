import { PictureInPicture2 } from 'lucide-react';
import { daemonSdk, getDesktopHostBridge } from '@/daemon-sdk';
import type { SparkItemView } from '@/domains/stores/orchestrationStore';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/ui';
import { SparkInspector } from './SparkInspector';
import type { RuntimeLine } from './useRuntimeJournal';

export interface SparkDialogsProps {
  detailSpark: SparkItemView | null;
  deleteId: string | null;
  activePipSparkId: string | null;
  busyId: string | null;
  pipAvailable: boolean;
  actionError: string;
  lines: RuntimeLine[];
  onCloseDetail: () => void;
  onRunInWorkbench: (sparkId: string) => void;
  onRequestDelete: (sparkId: string) => void;
  onCloseDelete: () => void;
  onOpenPip: (sparkId: string) => Promise<void>;
  onClosePip: () => Promise<void>;
  onChanged: () => Promise<void>;
  runAction: (id: string, fn: () => Promise<void>) => Promise<void>;
}

export function SparkDialogs({
  detailSpark,
  deleteId,
  activePipSparkId,
  busyId,
  pipAvailable,
  actionError,
  lines,
  onCloseDetail,
  onRunInWorkbench,
  onRequestDelete,
  onCloseDelete,
  onOpenPip,
  onClosePip,
  onChanged,
  runAction,
}: SparkDialogsProps) {
  return (
    <>
      <Dialog open={Boolean(detailSpark)} onOpenChange={open => !open && onCloseDetail()}>
        <DialogContent className="max-h-[85vh] space-y-3 overflow-auto p-5">
          {detailSpark ? (
            <>
              <DialogTitle>{detailSpark.name}</DialogTitle>
              <DialogDescription>
                ID: {detailSpark.sparkId}
                {detailSpark.version ? ` · v${detailSpark.version}` : ''}
                {detailSpark.origin ? ` · 来源 ${detailSpark.origin}` : ''}
              </DialogDescription>
              <p className="rounded-xl border-[length:var(--flint-hairline)] border-border bg-field p-3 text-xs text-text">
                {detailSpark.description || '无附加描述'}
              </p>
              {detailSpark.status === 'running' && (
                <Button size="sm" onClick={() => onRunInWorkbench(detailSpark.sparkId)}>
                  在工作台运行
                </Button>
              )}
              <SparkInspector key={detailSpark.sparkId} id={detailSpark.sparkId} lines={lines} />
              <div className="flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busyId !== null}
                  onClick={() => onRequestDelete(detailSpark.sparkId)}
                >
                  删除Spark
                </Button>
                <DialogClose render={<Button size="sm" variant="ghost">关闭</Button>} />
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!pipAvailable || busyId !== null}
                  title={pipAvailable ? undefined : '需要支持加载回执的Electron窗口宿主'}
                  onClick={() =>
                    void runAction(detailSpark.sparkId, async () => {
                      await onOpenPip(detailSpark.sparkId);
                      onCloseDetail();
                    })
                  }
                >
                  <PictureInPicture2 className="h-3.5 w-3.5" />
                  打开PiP浮窗
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!deleteId} busy={!!busyId} onOpenChange={open => { if (!open && !busyId) onCloseDelete(); }}>
        <AlertDialogContent className="space-y-3 p-5">
          <AlertDialogTitle>删除Spark？</AlertDialogTitle>
          <AlertDialogDescription>
            将停止 {deleteId} 的Worker，并永久移除安装目录及其本地数据。此操作无法撤销。
          </AlertDialogDescription>
          {actionError && <p role="alert">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              closeOnSuccess={false}
              size="sm"
              variant="danger"
              disabled={!!busyId || !deleteId}
              onConfirm={() => {
                if (!deleteId) return;
                return runAction(deleteId, async () => {
                  if (activePipSparkId === deleteId) await onClosePip();
                  await getDesktopHostBridge()?.window?.closeWindowByLabel('spark-window-' + deleteId);
                  await daemonSdk.rpc.invoke('flint_spark_delete', { request: { sparkId: deleteId } }, { timeoutTier: 'heavy' });
                  onCloseDelete();
                  await onChanged();
                });
              }}
            >
              确认永久删除
            </AlertDialogAction>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
