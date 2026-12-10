import { useState } from 'react';
import { Button } from '@/ui/primitives';
import { SshAuthFields } from './SshAuthFields';
import type { SshDialogAction } from './SshDialogAction';
import { SshChoice, SshInput } from './SshDialogForm';
import type { SshConfigHost, SshProfileAuth, SshSavedConnection } from './SshDialogInputs';
import { importedAuth, importableHost, sshOptionFields } from './SshFormModel';

interface EndpointProps {
  action: SshDialogAction;
  interactiveAuth?: boolean;
}

function EndpointAuth({ initial, action, interactiveAuth }: EndpointProps & { initial: SshProfileAuth }) {
  const [method, setMethod] = useState(initial.type);
  return <SshAuthFields initial={initial} method={method} onMethodChange={setMethod}
    allowNone={initial.type === 'None'} interactiveAuth={interactiveAuth} pick={action.pick} />;
}

function Options({ options }: { options?: SshSavedConnection['options'] }) {
  return <details data-slot="ssh-endpoint-options" open={options ? true : undefined}>
    <summary className="cursor-pointer text-sm flint-focus">连接超时与重试</summary>
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      {sshOptionFields.map(({ name, label, fallback, max }) => <SshInput key={name} name={name} label={label}
        type="number" min={1} max={max} step={1} defaultValue={options?.[name] ?? fallback} />)}
    </div>
  </details>;
}

export function SshEndpointFields({ saved, onList, ...authProps }: EndpointProps & {
  saved?: SshSavedConnection;
  onList: (signal: AbortSignal) => Promise<readonly SshConfigHost[]>;
}) {
  const [hosts, setHosts] = useState<readonly SshConfigHost[]>();
  const [source, setSource] = useState<SshConfigHost>();
  const initial = source ? importedAuth(source) : saved?.authType ?? importedAuth();
  return <>
    <div data-slot="ssh-config-import" className="grid gap-2">
      <Button size="sm" className="justify-self-start" onClick={() => {
        void authProps.action.run('hosts', onList, list => setHosts(list.filter(importableHost)));
      }}>读取 SSH config</Button>
      {hosts && (hosts.length ? <SshChoice name="configHost" label="从 SSH config 导入" value={source?.host ?? ''}
        onChange={e => setSource(hosts.find(h => h.host === e.target.value))}>
        <option value="">手动填写</option>
        {hosts.map(h => <option key={h.host} value={h.host}>{h.host}</option>)}
      </SshChoice> : <p role="status" className="text-sm text-text-muted">没有可导入的 SSH 主机，可手动填写。</p>)}
    </div>
    <div data-slot="ssh-endpoint-fields" key={source?.host ?? ''} className="grid min-w-0 gap-3">
      <SshInput name="host" label="SSH 主机" defaultValue={source ? source.hostname || source.host : saved?.host} />
      <div className="grid gap-3 sm:grid-cols-2">
        <SshInput name="port" label="SSH 端口" type="number" min={1} max={65535} step={1}
          defaultValue={(source ? source.port : saved?.port) ?? 22} />
        <SshInput name="username" label="SSH 用户名" defaultValue={source ? source.user : saved?.username} />
      </div>
      <SshInput name="proxyJump" label="跳板 ProxyJump（可选）" defaultValue={source ? source.proxyJump : saved?.proxyJump} />
      <EndpointAuth {...authProps} initial={initial} />
      <Options options={saved?.options} />
    </div>
  </>;
}

/** A remote container gets its *transport* from an explicit saved SSH host.
 * When editing, the embedded endpoint remains available even if the original
 * parent was deleted; never silently replace it with the first catalog item. */
export function SshParentFields({ parents, parent, preset, onSelect, ...authProps }: EndpointProps & {
  parents: readonly SshSavedConnection[]; parent?: SshSavedConnection; preset?: SshSavedConnection;
  onSelect: (id: string) => void;
}) {
  return <>
    <SshChoice name="parentId" label="Docker 所在 SSH 主机" value={parent?.id ?? ''}
      onChange={e => onSelect(e.target.value)}>
      <option value="">请选择已保存的 SSH 主机</option>
      {preset && <option value={preset.id}>当前配置：{preset.username}@{preset.host}:{preset.port}</option>}
      {parents.map(p => <option key={p.id} value={p.id}>{p.name} · {p.username}@{p.host}:{p.port}</option>)}
    </SshChoice>
    {!parent && !parents.length && <p className="text-sm text-text-muted">请先保存运行 Docker 的 SSH 主机。</p>}
    {parent && <div data-slot="ssh-parent-fields" key={parent.id} className="grid gap-3">
      <EndpointAuth {...authProps} initial={parent.authType} />
      <Options options={parent.options} />
    </div>}
    <p className="text-sm text-text-muted">远端 Docker 测试不证明文件或终端操作已进入容器。</p>
  </>;
}
