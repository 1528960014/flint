import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertDialog, AlertDialogTitle, AlertDialogContent, AlertDialogDescription, AlertDialogAction, AlertDialogCancel,
  NativeSelect, Button } from '@/ui';
import { useSectionDirty } from './useSectionDirty';
import { permissionMode, readPermissions, savePermissions, type PermissionMode } from './permissionPolicy';

export function PermissionsPage() {
  const [base, setBase] = useState<Awaited<ReturnType<typeof readPermissions>>>();
  const [mode, choose] = useState<PermissionMode>('ask');
  const [err, fail] = useState(''), [notice, report] = useState(''), [busy, lock] = useState(false), [confirm, ask] = useState(false);
  const operation = useRef(0), writing = useRef(false);
  const reload = useCallback(async () => {
    if (writing.current) return;
    const mine = ++operation.current;
    lock(true); fail(''); report('');
    try {
      const config = await readPermissions();
      if (operation.current === mine) { setBase(config); choose(permissionMode(config)); }
    } catch (e) { if (operation.current === mine) { fail(String(e)); setBase(undefined); } }
    finally { if (operation.current === mine) lock(false); }
  }, []);
  const invalidate = useCallback(() => { operation.current++; }, []);
  useEffect(() => { void reload(); return invalidate; }, [reload, invalidate]);
  useSectionDirty('ai.permissions:policy', !!base && mode !== permissionMode(base));
  useSectionDirty('ai.permissions:saving', busy && writing.current);
  async function apply() {
    if (!base || busy || writing.current) return;
    const mine = ++operation.current;
    writing.current = true; lock(true); fail(''); report('');
    try {
      const saved = await savePermissions(base, mode);
      if (operation.current === mine) { setBase(saved); report('权限设置已回读'); }
    } catch (e) { if (operation.current === mine) fail(String(e)); }
    finally { writing.current = false; if (operation.current === mine) lock(false); }
  }
  return <section data-slot="permissions-settings" className="grid gap-3"><h2 className="font-semibold">工具权限策略</h2>
    <p>只更改默认策略；保留 {base?.policy.rules.length ?? '—'}条已有规则。</p>
    <NativeSelect aria-label="工具权限模式" disabled={!base || busy} value={mode} onChange={e => choose(e.target.value as PermissionMode)}>
      {base && permissionMode(base) === 'legacy-auto' && <option value="legacy-auto">自动放行（沿用旧配置）</option>}
      <option value="ask">询问用户</option><option value="auto">模型审批</option><option value="full_access">完全访问</option></NativeSelect>
    <Button disabled={!base || busy || mode === permissionMode(base)} onClick={() => ask(true)}>应用权限更改…</Button>
    <AlertDialog open={confirm} onOpenChange={ask}><AlertDialogContent className="space-y-3 p-4"><AlertDialogTitle>更改工具权限？</AlertDialogTitle>
      <AlertDialogDescription>{mode === 'full_access' ? '完全访问可在不逐次询问的情况下执行工具。' : mode === 'auto' ? '工具请求可能由模型自动批准。' : '将恢复交互式询问。'}</AlertDialogDescription>
      <AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onConfirm={apply}>确认</AlertDialogAction></AlertDialogContent></AlertDialog>
    {err && <p role="alert">{err}</p>}{notice && <p role="status">{notice}</p>}
    <Button disabled={busy} onClick={() => void reload()}>重新读取权限</Button></section>;
}
