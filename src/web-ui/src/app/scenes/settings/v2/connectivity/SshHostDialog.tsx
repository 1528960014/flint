import { useState } from 'react';
import { Field, Input, NumberInput, Select } from '@openbitfun/ui';
import { resolveNewSshConnectionId } from '@/features/ssh-remote/resolveSshConnectionId';
import { sshApi } from '@/features/ssh-remote/sshApi';
import type { SSHAuthMethod } from '@/features/ssh-remote/types';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { ConnectionDialog } from './ConnectionDialog';
import { connectivityCopy } from './copy';

const defaultKey = '~/.ssh/id_ed25519';
const initial = { name: '', host: '', username: 'root', port: 22, auth: 'Agent', keyPath: defaultKey };

export function SshHostDialog({ close, refresh }: { close: () => void; refresh: () => void }) {
  const { t, i18n } = useI18n('settings');
  const { t: common } = useI18n('common');
  const scope = getActiveSurfaceScope();
  const notification = useNotification();
  const [draft, setDraft] = useState(initial);
  const dirty = (Object.keys(initial) as Array<keyof typeof initial>).some(key => initial[key] !== draft[key]);

  async function save() {
    const host = draft.host.trim();
    const username = draft.username.trim();
    if (!host || !username) throw new Error(t('remoteDevices.ssh.requiredFields'));
    if (!Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) {
      throw new Error(connectivityCopy(i18n.language)('invalidPort'));
    }
    const endpoint = { host, username, port: draft.port };
    const profiles = await sshApi.listSavedConnections();
    scope.assertCurrent();
    const identity = await resolveNewSshConnectionId(endpoint, item => !item.container && !item.wsl, profiles);
    scope.assertCurrent();
    if ('error' in identity) {
      throw new Error(identity.error === 'portScopedIdentityUnsupported'
        ? common('ssh.remote.portScopedIdentityUnsupported', { connection: identity.conflict.name || identity.conflict.id })
        : common('workspaceSource.hostDiscoveryFailed'));
    }
    // The shared resolver can return an existing id. Add must never overwrite that profile.
    if (profiles.some(item => item.id === identity.id)) throw new Error(connectivityCopy(i18n.language)('duplicate'));
    const auth: SSHAuthMethod = draft.auth === 'PrivateKey'
      ? { type: 'PrivateKey', keyPath: draft.keyPath.trim() || defaultKey }
      : { type: 'Agent' };
    await sshApi.saveConnection({ ...endpoint, id: identity.id, name: draft.name.trim() || host, auth });
    if (scope.isCurrent()) {
      notification.success(t('remoteDevices.ssh.saved'));
      refresh();
    }
  }

  return <ConnectionDialog id="application.network.ssh.add" title={t('remoteDevices.ssh.addDialogTitle')}
    dirty={dirty} onClose={close} onSave={save} failure={t('remoteDevices.ssh.saveFailed')}>
    {saving => <>
      <Field label={t('remoteDevices.ssh.name')} controlWidth="fill">
        <Input size="sm" value={draft.name} disabled={saving} placeholder="dev-server"
          onChange={e => setDraft({ ...draft, name: e.target.value })} />
      </Field>
      <Field label={t('remoteDevices.ssh.host')} controlWidth="fill" required>
        <Input size="sm" value={draft.host} disabled={saving} placeholder="192.0.2.10"
          onChange={e => setDraft({ ...draft, host: e.target.value })} />
      </Field>
      <Field label={t('remoteDevices.ssh.port')} controlWidth="fill">
        <NumberInput size="sm" min={1} max={65535} value={draft.port} disabled={saving}
          onValueChange={port => setDraft({ ...draft, port })} />
      </Field>
      <Field label={t('remoteDevices.ssh.username')} controlWidth="fill" required>
        <Input size="sm" value={draft.username} disabled={saving}
          onChange={e => setDraft({ ...draft, username: e.target.value })} />
      </Field>
      <Field label={t('remoteDevices.ssh.authType')} controlWidth="fill">
        <Select size="sm" value={draft.auth} disabled={saving} options={[
          { value: 'Agent', label: 'SSH Agent' },
          { value: 'PrivateKey', label: t('remoteDevices.ssh.authPrivateKey') },
        ]} onValueChange={auth => setDraft({ ...draft, auth: String(auth) })} />
      </Field>
      {draft.auth === 'PrivateKey' && <Field label={t('remoteDevices.ssh.keyPath')} controlWidth="fill">
        <Input size="sm" value={draft.keyPath} disabled={saving} placeholder={defaultKey}
          onChange={e => setDraft({ ...draft, keyPath: e.target.value })} />
      </Field>}
    </>}
  </ConnectionDialog>;
}
