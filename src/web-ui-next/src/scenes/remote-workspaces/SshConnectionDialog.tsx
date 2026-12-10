import { useState } from 'react';
import { Button } from '@/ui/primitives';
import { useSshDialogAction } from './SshDialogAction';
import { SshChoice, SshDialogForm, SshInput } from './SshDialogForm';
import type {
  SshConfigHost, SshConnectionInput, SshContainerChoice, SshDialogProps, SshProfileInput,
  SshSavedConnection, SshTarget, SshTestReport, SshWslDistributions,
} from './SshDialogInputs';
import { clearCredentials, oneTimeAuth, readProfile, summarizeProbe, targetOf } from './SshFormModel';
import { SshEndpointFields, SshParentFields } from './SshEndpointFields';
import { SshDockerFields, SshWslFields } from './SshTargetFields';

export interface SshConnectionDialogProps extends SshDialogProps {
  saved?: SshSavedConnection;
  savedConnections: readonly SshSavedConnection[];
  onSave: (profile: SshProfileInput, signal: AbortSignal) => Promise<void>;
  onTest: (config: SshConnectionInput, signal: AbortSignal) => Promise<SshTestReport>;
  onListConfigHosts: (signal: AbortSignal) => Promise<readonly SshConfigHost[]>;
  onListWslDistributions: (signal: AbortSignal) => Promise<SshWslDistributions>;
  onListDockerContainers: (config: SshConnectionInput, signal: AbortSignal) => Promise<readonly SshContainerChoice[]>;
}

const targets: Record<SshTarget, string> = {
  ssh: 'SSH 主机', wsl: 'WSL 发行版', localDocker: '本机 Docker 容器',
  remoteDocker: '远端 Docker 容器', containerSshd: '容器自己的 SSH 端点',
};

export function SshConnectionDialog(props: SshConnectionDialogProps) {
  return props.open ? <ConnectionEditor key={JSON.stringify([props.scopeKey, props.saved?.id])} {...props} /> : null;
}

function ConnectionEditor({ saved, savedConnections, onClose, returnFocusRef, interactiveAuth, onPickKeyPath,
  onSave, onTest, onListConfigHosts, onListDockerContainers, onListWslDistributions }: SshConnectionDialogProps) {
  const [report, setReport] = useState<ReturnType<typeof summarizeProbe>>();
  const action = useSshDialogAction(onClose, onPickKeyPath, () => setReport(undefined));
  const [id] = useState(() => saved?.id ?? crypto.randomUUID());
  const [target, setTarget] = useState(() => targetOf(saved));
  const preset = target === targetOf(saved) ? saved : undefined;
  const [parentId, setParentId] = useState(() => saved && targetOf(saved) === 'remoteDocker' ? saved.id : '');
  const parents = savedConnections.filter(p => !p.container && !p.wsl && !p.hasProxyCommand
    && p.host.toLowerCase() !== 'local' && !(p.authType.type === 'None' && /^(localhost|127\.0\.0\.1)$/i.test(p.host)));
  const parent = target !== 'remoteDocker' ? undefined
    : parentId && parentId === preset?.id ? preset : parents.find(p => p.id === parentId);
  const [wsl, setWsl] = useState<SshWslDistributions>();
  const docker = target === 'remoteDocker' || target === 'localDocker';
  const blocked = !!saved?.hasProxyCommand;

  function profile(form: HTMLFormElement, intent: 'test' | 'save' | 'discover') {
    return readProfile(form, { id, saved: preset, target, parent, wsl, allowNone: (parent ?? preset)?.authType.type === 'None' }, intent);
  }
  function request(form: HTMLFormElement, intent: 'test' | 'discover'): SshConnectionInput {
    const config = profile(form, intent);
    const auth = config.auth.type === 'PrivateKey' && (config.wsl || config.container?.local)
      ? config.auth : oneTimeAuth(form, config.auth, interactiveAuth);
    clearCredentials(form);
    return { ...config, auth };
  }
  function save() {
    const form = action.formRef.current;
    if (!form || blocked) return;
    void action.run('save', signal => {
      const config = profile(form, 'save');
      clearCredentials(form);
      return onSave(config, signal);
    }, onClose);
  }
  function test() {
    const form = action.formRef.current;
    if (!form || blocked) return;
    setReport(undefined);
    void action.run('test', signal => onTest(request(form, 'test'), signal), result => setReport(summarizeProbe(result)));
  }

  return <SshDialogForm action={action} title={saved ? '编辑连接' : '添加连接'}
    description="配置保存到当前宿主；测试不会建立工作区。密码、口令和验证码仅用于本次请求。"
    initialField="target" returnFocusRef={returnFocusRef} onSubmit={save} submitLabel="保存配置" submitDisabled={blocked}
    onChange={name => {
      setReport(undefined);
      if (['target', 'parentId', 'host', 'username', 'port', 'proxyJump', 'configHost'].includes(name)) {
        clearCredentials(action.formRef.current);
      }
    }}
    actions={<Button disabled={!!action.busy || blocked} onClick={test}>测试连接</Button>}>
    <SshChoice label="目标类型" name="target" value={target} onChange={e => setTarget(e.target.value as SshTarget)}>
      {Object.entries(targets).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </SshChoice>
    <SshInput name="name" label="连接名称（可选）" defaultValue={saved?.name} />
    {blocked ? <p role="alert">此配置含宿主管理的 ProxyCommand，请在原宿主管理。</p> : <>
      {(target === 'ssh' || target === 'containerSshd') && <SshEndpointFields key={target} saved={preset}
        action={action} interactiveAuth={interactiveAuth} onList={onListConfigHosts} />}
      {target === 'remoteDocker' && <SshParentFields parents={parents} preset={preset} parent={parent}
        onSelect={setParentId} action={action} interactiveAuth={interactiveAuth} />}
      {docker && <SshDockerFields key={JSON.stringify([target, parent?.id])} saved={preset} action={action}
        canDiscover={target === 'localDocker' || !!parent}
        onList={signal => onListDockerContainers(request(action.formRef.current!, 'discover'), signal)} />}
      {target === 'containerSshd' && <SshInput name="containerName" label="容器名称（可选）" defaultValue={preset?.container?.name} />}
      {target === 'wsl' && <SshWslFields saved={preset} action={action} result={wsl} onResult={setWsl} onList={onListWslDistributions} />}
    </>}
    <SshInput name="defaultWorkspace" label="默认工作区路径（可选）" defaultValue={saved?.defaultWorkspace} />
    {report && <div role="status" data-slot="ssh-probe-report" className="space-y-1 text-sm">
      <p>{report.passed ? '连接测试通过' : '连接测试未通过'}</p>
      <ul>{report.stages.map((stage, i) => <li key={i}>{stage.title}：{stage.passed ? '通过' : '未通过'}</li>)}</ul>
    </div>}
  </SshDialogForm>;
}
