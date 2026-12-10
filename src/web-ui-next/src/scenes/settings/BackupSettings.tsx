import { useState } from 'react';
import { settingsTools } from '@/domains/parity-extras/settings';
import { AlertDialog, AlertDialogContent, AlertDialogAction, AlertDialogCancel, AlertDialogTitle, AlertDialogDescription, Button, Input } from '@/ui';
import { useSectionDirty } from './useSectionDirty';

export function BackupSettings() {
  const [file,pick]=useState<File>(),[confirm,ask]=useState(false),[busy,setBusy]=useState(false),[message,report]=useState(''),[error,fail]=useState('');
  useSectionDirty('data.backup:saving',busy);
  const run=async(fn:()=>Promise<string>)=>{if(busy)return;setBusy(true);report('');fail('');
    try{report(await fn());}catch(e){fail(String(e));}finally{setBusy(false);}};
  return <section data-slot="backup-settings" className="grid gap-3"><h2 className="text-lg font-semibold">配置备份与恢复</h2>
    <p>备份可能包含模型凭据及个人设置。只保存到由你控制的位置，不要分享该文件。</p>
    <Button disabled={busy} onClick={()=>void run(async()=>await settingsTools.saveBackup()?'备份已保存到所选位置':'已取消导出')}>导出备份…</Button>
    <Input disabled={busy} aria-label="选择Flint配置备份" type="file" accept=".json,application/json" onChange={e=>pick(e.target.files?.[0])}/>
    <Button disabled={!file || busy} onClick={()=>ask(true)}>恢复所选备份…</Button>
    <AlertDialog open={confirm} onOpenChange={ask}><AlertDialogContent className="space-y-3 p-5">
      <AlertDialogTitle>用备份覆盖当前配置项？</AlertDialogTitle><AlertDialogDescription>{file?.name} · 建议先导出当前配置。恢复后将回读每个导入字段。</AlertDialogDescription>
      <AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onConfirm={()=>run(async()=>{
        if(!file || file.size>16*1024*1024)throw Error('备份过大或未选择');
        const n=await settingsTools.verifyRestore(JSON.parse(await file.text()));pick(undefined);
        return '已恢复并回读 '+n+' 个顶层配置项。';
      })}>确认恢复</AlertDialogAction></AlertDialogContent></AlertDialog>
    <Button disabled={busy} onClick={()=>void run(async()=>{const r=await settingsTools.validate();if(typeof r.valid!=='boolean' || !Array.isArray(r.errors) || r.valid !== (r.errors.length===0))throw Error('校验回执无效');
      return r.errors.length?'发现 '+r.errors.length+' 个配置问题':'配置校验通过';})}>校验当前配置</Button>
    {message&&<p role="status">{message}</p>}{error&&<p role="alert">{error}</p>}</section>;
}
