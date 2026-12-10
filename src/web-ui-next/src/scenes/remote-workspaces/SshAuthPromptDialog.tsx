import { useState } from 'react';
import { SshAuthFields } from './SshAuthFields';
import { useSshDialogAction } from './SshDialogAction';
import { SshDialogForm, SshInput } from './SshDialogForm';
import type { SshConnectionInput, SshConnectReceipt, SshDialogProps, SshSavedConnection } from './SshDialogInputs';
import { clearCredentials, reconnectConfig, SshFieldIssue } from './SshFormModel';

export interface SshAuthPromptDialogProps extends SshDialogProps {
  saved: SshSavedConnection;
  onAuthenticate: (config: SshConnectionInput, signal: AbortSignal) => Promise<SshConnectReceipt>;
}

export function SshAuthPromptDialog(props: SshAuthPromptDialogProps) {
  return props.open ? <AuthPrompt key={JSON.stringify([props.scopeKey, props.saved.id])} {...props} /> : null;
}

function AuthPrompt({ saved, interactiveAuth, onPickKeyPath, onAuthenticate, onClose, returnFocusRef }: SshAuthPromptDialogProps) {
  const action = useSshDialogAction(onClose, onPickKeyPath);
  const [method, setMethod] = useState(saved.authType.type);
  const unavailable = !!(saved.wsl || saved.container?.local || saved.authType.type === 'None' || saved.hasProxyCommand);
  const needsInteractive = method === 'Password' || method === 'KeyboardInteractive';

  function authenticate() {
    const form = action.formRef.current;
    if (!form || unavailable) return;
    void action.run('auth', signal => {
      const config = reconnectConfig(form, saved, interactiveAuth);
      clearCredentials(form);
      return onAuthenticate(config, signal);
    }, receipt => {
      if (!receipt.success || receipt.connectionId !== saved.id) {
        throw new SshFieldIssue('', '宿主没有确认此连接的认证。请检查凭据后重试。');
      }
      onClose();
    });
  }

  return <SshDialogForm action={action} title="SSH 重新认证"
    description="凭据仅用于本次连接，不会修改已保存的配置。"
    initialField={needsInteractive && interactiveAuth ? 'password' : 'authMethod'} returnFocusRef={returnFocusRef}
    onSubmit={authenticate} submitLabel="认证并连接" submitDisabled={unavailable || (needsInteractive && !interactiveAuth)}>
    <p className="break-all text-sm">{saved.name} · {saved.host}:{saved.port}</p>
    {unavailable ? <p role="status">此配置不支持 SSH 重新认证。</p> : <>
      <SshInput name="username" label="SSH 用户名" defaultValue={saved.username}
        onChange={() => clearCredentials(action.formRef.current)} />
      <SshAuthFields initial={saved.authType} method={method} onMethodChange={setMethod}
        interactiveAuth={interactiveAuth} pick={action.pick} />
    </>}
  </SshDialogForm>;
}
