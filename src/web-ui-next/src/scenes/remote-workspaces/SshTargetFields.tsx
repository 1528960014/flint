import { useState } from 'react';
import { Button } from '@/ui/primitives';
import type { SshDialogAction } from './SshDialogAction';
import { SshChoice, SshInput } from './SshDialogForm';
import type { SshContainerChoice, SshSavedConnection, SshWslDistributions } from './SshDialogInputs';
import { validContainerName } from './SshFormModel';

interface TargetProps { saved?: SshSavedConnection; action: SshDialogAction }

export function SshDockerFields({ saved, action, canDiscover, onList }: TargetProps & {
  canDiscover: boolean;
  onList: (signal: AbortSignal) => Promise<readonly SshContainerChoice[]>;
}) {
  const preset = saved?.container;
  const [name, setName] = useState(preset?.name ?? '');
  const [choices, setChoices] = useState<readonly string[]>();
  return <>
    <SshInput name="containerName" label="容器名称或 ID" value={name} onChange={e => setName(e.target.value)} />
    <Button size="sm" className="justify-self-start" disabled={!canDiscover} onClick={() => {
      setChoices(undefined);
      void action.run('docker', onList, rows => {
        setChoices([...new Set(rows.map(row => row.name || row.id).filter(validContainerName))]);
      });
    }}>读取容器列表</Button>
    {choices && (choices.length ? <SshChoice name="containerChoice" label="从容器列表选择"
      value={choices.includes(name) ? name : ''} onChange={e => setName(e.target.value)}>
      <option value="" disabled>请选择容器</option>
      {choices.map(item => <option key={item} value={item}>{item}</option>)}
    </SshChoice> : <p role="status" className="text-sm text-text-muted">未发现容器，也可手动输入容器名称或 ID。</p>)}
    <SshChoice name="access" label="容器访问方式" defaultValue={preset?.access ?? 'auto'}>
      <option value="auto">自动</option><option value="docker-exec">Docker exec</option>
    </SshChoice>
    <SshInput name="dockerPath" label="Docker 程序路径" defaultValue={preset?.dockerPath ?? 'docker'}
      onChange={() => setChoices(undefined)} />
    <SshInput name="shell" label="容器 Shell" defaultValue={preset?.shell ?? '/bin/sh'} />
    <SshInput name="containerUser" label="容器用户（可选）" defaultValue={preset?.user} />
    <SshChoice name="interactive" label="容器交互模式" defaultValue={preset?.interactive === false ? 'no' : 'yes'}>
      <option value="yes">启用</option><option value="no">停用</option>
    </SshChoice>
  </>;
}

export function SshWslFields({ saved, action, onList, result, onResult }: TargetProps & {
  onList: (signal: AbortSignal) => Promise<SshWslDistributions>;
  result?: SshWslDistributions; onResult: (result: SshWslDistributions | undefined) => void;
}) {
  const preset = saved?.wsl;
  const [selected, setSelected] = useState(preset?.distribution ?? '');
  const installed = result?.supported ? result.distributions : [];
  return <>
    <Button size="sm" className="justify-self-start" onClick={() => {
      onResult(undefined);
      void action.run('wsl', onList, list => {
        onResult(list);
        // Refresh cannot silently move a saved profile to a different distro.
        if (!preset && !list.distributions.includes(selected)) setSelected('');
      });
    }}>读取 WSL 发行版</Button>
    <SshChoice name="distribution" label="WSL 发行版" value={selected} onChange={e => setSelected(e.target.value)}>
      <option value="">请选择已安装的发行版</option>
      {preset && !installed.includes(preset.distribution) &&
        <option value={preset.distribution}>{preset.distribution}（已保存，未验证）</option>}
      {installed.map(distro => <option key={distro} value={distro}>{distro}</option>)}
    </SshChoice>
    {result && (!result.supported || !installed.length) && <p role="status" className="text-sm text-text-muted">
      {result.supported ? '宿主没有已安装的 WSL 发行版。' : '当前宿主不支持 WSL。'}
    </p>}
    <SshInput name="wslUser" label="WSL 用户（可选）" defaultValue={preset?.user} />
  </>;
}
