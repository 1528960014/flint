import { useRef, useState } from 'react';
import { getDesktopHostBridge } from '@/daemon-sdk';
import { Button, Dialog, DialogContent, DialogDescription, DialogTitle } from '@/ui';
import { inspectPackage, installReviewed, type PackageReview } from './sparkPackages';

export function PackageImport({ onChanged }: { onChanged: () => Promise<void> }) {
  const [pending, setPending] = useState<PackageReview | null>(null);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const dialog = getDesktopHostBridge()?.dialog;
  async function act(install: boolean) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      if (!install) {
        if (!dialog) throw new Error('当前宿主不能选择本机安装包');
        const picked = await dialog.open({ multiple: false, filters: [{ name: 'Spark', extensions: ['spark'] }] });
        const file = Array.isArray(picked) ? picked[0] : picked;
        if (typeof file === 'string') setPending(await inspectPackage(file));
      } else if (pending) {
        await installReviewed(pending);
        setNotice('已导入 ' + pending.review.manifest.name);
        await onChanged();
      }
    } catch (err) {
      setError(String(err));
    } finally {
      // Import consumes the handle even on validation/expiry failure.
      if (install) setPending(null);
      lock.current = false;
      setBusy(false);
    }
  }
  return <div className="space-y-2">
    <Button size="sm" disabled={busy || !dialog} title={dialog ? undefined : '需要桌面宿主'}
      onClick={() => void act(false)}>{busy ? '正在处理…' : '导入 .spark包'}</Button>
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {notice && <p role="status" className="text-xs text-success">{notice}</p>}
    <Dialog open={!!pending} onOpenChange={open => { if (!open && !busy) setPending(null); }}>
      <DialogContent className="max-h-[80vh] space-y-3 overflow-auto p-5">
        <DialogTitle>审阅Spark权限</DialogTitle>
        {pending && <>
          <DialogDescription>{pending.review.manifest.name} · {pending.review.manifest.id} · {pending.review.manifest.version}</DialogDescription>
          <p className="break-all text-xs">{pending.review.archivePath}<br />SHA-256: {pending.review.archiveSha256}</p>
          <h3 className="text-sm font-medium">申请的权限范围</h3>
          {pending.review.permissions.length ? <ul className="space-y-2">{pending.review.permissions.map(p =>
            <li key={p.permission}><strong>{p.permission}</strong> · {p.description}</li>)}</ul> : <p>未申请额外权限。</p>}
          <details><summary>{pending.review.files.length}个文件 · {pending.review.totalBytes} B</summary>
            {pending.review.files.map(f => <p className="break-all text-xs" key={f.path}>{f.path} · {f.bytes} B</p>)}</details>
          {pending.review.warnings.map((w,i) => <p key={i} className="text-xs text-warning">{w}</p>)}
          <div className="flex justify-end gap-2">
            <Button disabled={busy} variant="ghost" onClick={() => setPending(null)}>取消</Button>
            <Button disabled={busy} onClick={() => void act(true)}>批准以上权限并导入</Button>
          </div>
        </>}
      </DialogContent>
    </Dialog>
  </div>;
}
