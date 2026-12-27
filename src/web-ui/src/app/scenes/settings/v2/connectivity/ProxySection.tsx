import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, Switch } from '@openbitfun/ui';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { patchConfigWithFallback } from '@/infrastructure/config/services/configV2Client';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import type { ProxyConfig } from '@/infrastructure/config/types';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useNotification } from '@/shared/notification-system';
import { useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow, SettingsRowGroup } from '../primitives';
import { connectivityCopy } from './copy';
import { ProxyAuthDialog } from './ProxyAuthDialog';

const PATH = 'ai.proxy';

function normalize(value?: ProxyConfig | null): ProxyConfig {
  return {
    ...value,
    enabled: Boolean(value?.enabled),
    url: value?.url ?? '',
    username: value?.username ?? undefined,
    password: value?.password ?? undefined,
  };
}

export function parseProxyUrl(text: string): URL | null {
  const value = text.trim();
  if (!/^(?:https?|socks5h?):\/\/[^/\\?#]/i.test(value) || /[\s\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.hostname && url.port !== '0' ? url : null;
  } catch {
    return null;
  }
}

export function ProxySection() {
  const { t, i18n } = useI18n('settings');
  const copy = connectivityCopy(i18n.language);
  const seed = useConfigSeed([PATH]);
  const [proxy, setProxy] = useState(() => seed.loaded ? normalize(seed.get<ProxyConfig | null>(PATH, null)) : null);
  const [failed, setFailed] = useState(false);
  const version = useRef(0);
  const scope = getActiveSurfaceScope();
  const refresh = useCallback(async () => {
    const request = ++version.current;
    setFailed(false);
    try {
      const next = await configManager.getOptionalConfig<ProxyConfig>(PATH);
      if (scope.isCurrent() && request === version.current) setProxy(normalize(next));
    } catch {
      if (scope.isCurrent() && request === version.current) setFailed(true);
    }
  }, [scope]);

  useEffect(() => {
    const stop = configManager.watch(PATH, refresh);
    if (!seed.loaded) void refresh();
    return () => { ++version.current; stop(); };
  }, [refresh, seed.loaded]);

  if (!proxy && !failed) return <ConfigLoadingState label={copy('proxyLoading')} rows={3} />;
  return <>
    {failed && <ConfigRetryState message={copy('proxyLoadFailed')} retryLabel={t('remoteDevices.actions.retry')}
      onRetry={() => void refresh()} />}
    {proxy && <ProxyRows proxy={proxy} onSaved={next => { ++version.current; setProxy(next); }} />}
  </>;
}

function ProxyRows({ proxy, onSaved }: { proxy: ProxyConfig; onSaved: (value: ProxyConfig) => void }) {
  const { t, i18n } = useI18n('settings');
  const { t: models } = useI18n('settings/models');
  const { t: defaults } = useI18n('settings/default-model');
  const copy = connectivityCopy(i18n.language);
  const notification = useNotification();
  const [editing, setEditing] = useState(false);
  const configured = Boolean(proxy.username || proxy.password);
  const scope = getActiveSurfaceScope();
  const queue = useRef(Promise.resolve());

  // ai.proxy is one optional object, not three independent storage keys. Serialize
  // read/merge/write so blur followed by a click cannot resurrect an old field.
  function commit(patch: Partial<ProxyConfig>) {
    const write = queue.current.then(async () => {
      scope.assertCurrent();
      let current: ProxyConfig;
      try {
        current = normalize(await configManager.getOptionalConfig<ProxyConfig>(PATH));
      } catch {
        throw new Error(copy('proxyLoadFailed'));
      }
      scope.assertCurrent();
      const next = { ...current, ...patch };
      if (next.enabled && !parseProxyUrl(next.url)) {
        throw new Error(next.url.trim() ? t('networkProxy.invalidUrl') : copy('proxyRequired'));
      }
      try {
        await patchConfigWithFallback([{ path: PATH, op: 'set', value: next }]);
      } catch (error) {
        // Transport errors may include the serialized credential payload; only expose safe conflict hints.
        const rawCode = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
        const rawMsg = error instanceof Error ? error.message : '';
        const isConflict = rawCode === 'CONFLICT'
          || rawCode === 'revision_conflict'
          || /revision.?conflict|stale.?revision|409/i.test(`${rawCode} ${rawMsg}`);
        if (isConflict) {
          throw new Error(copy('proxyConflict'));
        }
        throw new Error(models('messages.saveFailed'));
      }
      scope.assertCurrent();
      onSaved(next);
    });
    queue.current = write.catch(() => undefined);
    return write;
  }

  const url = useBlurCommitDraft({
    value: proxy.url,
    validate: text => {
      if (!text.trim()) return proxy.enabled ? copy('proxyRequired') : null;
      return parseProxyUrl(text) ? null : t('networkProxy.invalidUrl');
    },
    onCommit: text => commit({ url: text.trim() }),
  });
  useSettingsDraft({
    id: 'application.network.proxy', pageId: 'application.network', label: models('proxy.url'),
    dirty: url.dirty || url.pending, saving: url.pending, save: url.commit, discard: url.reset,
  });
  const enabled = useSettingsApply<boolean>({
    value: proxy.enabled,
    onCommit: async next => {
      if (next && url.dirty && !await url.commit()) throw new Error(t('networkProxy.invalidUrl'));
      await commit({ enabled: next });
    },
  });

  function checkFormat() {
    const address = parseProxyUrl(url.inputProps.value);
    if (!enabled.value && !url.inputProps.value.trim()) return notification.info(t('networkProxy.directMode'));
    if (!address) return notification.error(t('networkProxy.invalidUrl'));
    // Never put URL userinfo, paths or query parameters in notifications.
    notification.success(t('networkProxy.urlValid', { url: `${address.protocol}//${address.host}` }));
  }

  return <>
    <SettingsRowGroup title={defaults('sections.proxy')} actions={
      <Button size="sm" variant="outline" onClick={checkFormat}>{t('networkProxy.checkFormat')}</Button>
    }>
      <SettingsRow id="conn.proxyEnabled" width="switch" description={t('networkProxy.description')}
        hint={models('proxy.enableHint')} feedback={enabled}>
        <Switch aria-label={models('proxy.enable')} checked={enabled.value} disabled={enabled.pending}
          onChange={event => void enabled.apply(event.target.checked)} />
      </SettingsRow>
      <SettingsRow id="conn.proxyUrl" width="input" description={copy('proxyUrl')} feedback={url}>
        <Input {...url.inputProps} size="sm" aria-label={models('proxy.url')} autoComplete="off"
          spellCheck={false} placeholder={models('proxy.urlPlaceholder')} />
      </SettingsRow>
      <SettingsRow id="conn.proxyAuth" width="choice" hint={copy('storage')}
        description={copy(configured ? 'configured' : 'notConfigured')}>
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>
          {copy(configured ? 'edit' : 'configure')}
        </Button>
      </SettingsRow>
    </SettingsRowGroup>
    {editing && <ProxyAuthDialog proxy={proxy} commit={commit} close={() => setEditing(false)} />}
  </>;
}
