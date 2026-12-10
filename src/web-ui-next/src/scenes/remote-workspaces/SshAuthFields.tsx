import { Button } from '@/ui/primitives';
import type { SshDialogAction } from './SshDialogAction';
import { SshChoice, SshInput, SshSecret } from './SshDialogForm';
import type { SshDialogProps, SshProfileAuth } from './SshDialogInputs';
import { safePath } from './SshFormModel';

const methods = { Agent: 'SSH Agent', PrivateKey: '私钥', Password: '密码', KeyboardInteractive: '键盘交互认证', None: '无凭据' };
interface PathFieldProps {
  name: string; label: string; path?: string; kind: Parameters<NonNullable<SshDialogProps['onPickKeyPath']>>[0];
  pick: SshDialogAction['pick'];
}
function PathField({ name, label, path, kind, pick }: PathFieldProps) {
  return <div className="flex min-w-0 items-end gap-2">
    <div className="min-w-0 flex-1"><SshInput name={name} label={label} defaultValue={path && safePath(path) ? path : ''}
      onPaste={e => { if (!safePath(e.clipboardData.getData('text'))) e.preventDefault(); }} /></div>
    {pick && <Button size="sm" aria-label={'选择' + label} onClick={() => pick(kind, name)}>浏览</Button>}
  </div>;
}
export interface SshAuthFieldsProps {
  initial: SshProfileAuth;
  method: SshProfileAuth['type'];
  onMethodChange: (method: SshProfileAuth['type']) => void;
  allowNone?: boolean;
  interactiveAuth?: boolean;
  pick?: SshDialogAction['pick'];
}
export function SshAuthFields({ initial, method, onMethodChange, allowNone, interactiveAuth, pick }: SshAuthFieldsProps) {
  const key = initial.type === 'PrivateKey' ? initial : undefined;
  const agent = initial.type === 'Agent' ? initial : undefined;
  return <>
    <SshChoice name="authMethod" label="认证方式" value={method} onChange={e => {
      const type = e.target.value;
      if (Object.hasOwn(methods, type)) onMethodChange(type as SshProfileAuth['type']);
    }}>{(Object.keys(methods) as Array<keyof typeof methods>).filter(m => m !== 'None' || allowNone || initial.type === m)
      .map(m => <option key={m} value={m}>{methods[m]}</option>)}</SshChoice>
    <div data-slot="ssh-auth-fields" key={method} className="grid min-w-0 gap-3">
      {method === 'PrivateKey' && <>
        <PathField name="keyPath" label="私钥路径" path={key?.keyPath} kind="privateKey" pick={pick} />
        <PathField name="certificatePath" label="证书路径（可选）" path={key?.certificatePath} kind="certificate" pick={pick} />
        {interactiveAuth ? <SshSecret name="passphrase" label="私钥口令（可选）" />
          : <p className="text-xs text-text-muted">此宿主未确认支持私钥口令；请使用已解锁的密钥或 SSH Agent。</p>}
      </>}
      {method === 'Agent' && <>
        <SshInput name="keyFingerprint" label="Agent 密钥指纹（可选）" defaultValue={agent?.keyFingerprint} />
        <PathField name="fallbackKeyPath" label="备用私钥路径（可选）" path={agent?.fallbackKeyPath} kind="fallbackKey" pick={pick} />
      </>}
      {(method === 'Password' || method === 'KeyboardInteractive') && (interactiveAuth ? <>
        <SshSecret name="password" label={method === 'Password' ? '本次密码' : '挑战密码'} />
        {method === 'KeyboardInteractive' && <SshSecret name="otp" label="一次性验证码" />}
      </> : <p className="text-sm text-text-muted">此宿主未确认支持交互认证；可改用密钥或 SSH Agent。</p>)}
      {method === 'None' && !allowNone && <p className="text-sm text-warning">当前宿主未确认支持无凭据认证。</p>}
    </div>
  </>;
}
