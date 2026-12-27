import { useState } from 'react';
import { Field, Input, Switch } from '@openbitfun/ui';
import type { ProxyConfig } from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n';
import { ConnectionDialog } from './ConnectionDialog';
import { connectivityCopy } from './copy';

interface Props {
  proxy: ProxyConfig;
  commit: (patch: Partial<ProxyConfig>) => Promise<void>;
  close: () => void;
}

export function ProxyAuthDialog({ proxy, commit, close }: Props) {
  const { t, i18n } = useI18n('settings/models');
  const copy = connectivityCopy(i18n.language);
  const [initialName] = useState(proxy.username ?? '');
  const [username, setUsername] = useState(initialName);
  const [password, setPassword] = useState('');
  const [remove, setRemove] = useState(false);
  const nameChanged = username.trim() !== initialName;

  return <ConnectionDialog id="application.network.proxy.auth" title={copy('proxyAuth')}
    failure={t('messages.saveFailed')} onClose={close}
    dirty={nameChanged || Boolean(password) || remove}
    onSave={() => commit({
      ...(nameChanged ? { username: username.trim() || undefined } : {}),
      ...(remove || password ? { password: remove ? undefined : password } : {}),
    })}>
    {saving => <>
      <Field label={t('proxy.username')} controlWidth="fill">
        <Input size="sm" autoComplete="off" value={username} disabled={saving}
          placeholder={t('proxy.usernamePlaceholder')} onChange={e => setUsername(e.target.value)} />
      </Field>
      <Field label={t('proxy.password')} controlWidth="fill" description={copy('storage')}>
        <Input size="sm" type="password" autoComplete="new-password" value={password} disabled={saving || remove}
          placeholder={proxy.password ? copy('keepPassword') : t('proxy.passwordPlaceholder')}
          onChange={e => setPassword(e.target.value)} />
      </Field>
      {proxy.password && <Field label={copy('clearPassword')} orientation="horizontal">
        <Switch checked={remove} disabled={saving} onChange={e => setRemove(e.target.checked)} />
      </Field>}
    </>}
  </ConnectionDialog>;
}
