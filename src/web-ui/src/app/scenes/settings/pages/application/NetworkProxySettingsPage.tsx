import { useCallback, useEffect, useState } from 'react';
import { Button, Disclosure, Input, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ConfigActionBar,
  ConfigLoadingState,
  ConfigPageRow,
  ConfigPageSection,
  ConfigRetryState,
} from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import type { ProxyConfig } from '@/infrastructure/config/types';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';
import type { SettingsPageProps } from '../../settingsTypes';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import { SettingsPage } from '../shared/SettingsPage';

const log = createLogger('NetworkProxySettingsPage');

const EMPTY_PROXY: ProxyConfig = {
  enabled: false,
  url: '',
  username: '',
  password: '',
};

function isValidProxyUrl(raw: string): boolean {
  if (!raw || /\s/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' ||
        parsed.protocol === 'https:' ||
        parsed.protocol === 'socks5:' ||
        parsed.protocol === 'socks5h:') &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

function normalizeProxy(value: ProxyConfig | null | undefined): ProxyConfig {
  return {
    enabled: Boolean(value?.enabled),
    url: value?.url ?? '',
    username: value?.username ?? '',
    password: value?.password ?? '',
  };
}

function sameProxy(a: ProxyConfig, b: ProxyConfig): boolean {
  return (
    a.enabled === b.enabled
    && a.url.trim() === b.url.trim()
    && (a.username ?? '') === (b.username ?? '')
    && (a.password ?? '') === (b.password ?? '')
  );
}

const NetworkProxySettingsPage = ({ sectionId, navigationRequestId }: Partial<SettingsPageProps>) => {
  const { t } = useTranslation('settings/models');
  const { t: tDefault } = useTranslation('settings/default-model');
  const { t: tSettings } = useTranslation('settings');
  const notification = useNotification();
  const seed = useConfigSeed(['ai.proxy']);
  const seeded = seed.loaded ? normalizeProxy(seed.get<ProxyConfig | null>('ai.proxy', null)) : null;

  const [committed, setCommitted] = useState<ProxyConfig>(seeded ?? EMPTY_PROXY);
  const [draft, setDraft] = useState<ProxyConfig>(seeded ?? EMPTY_PROXY);
  const [loading, setLoading] = useState(!seed.loaded);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [authOpen, setAuthOpen] = useState(sectionId === 'proxy-auth');
  const authAnchor = useSettingsSectionAnchor('proxy-auth', authOpen && !loading && !loadFailed);
  useEffect(() => {
    if (sectionId === 'proxy-auth') setAuthOpen(true);
  }, [navigationRequestId, sectionId]);

  const loadProxy = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setLoading(true);
    setLoadFailed(false);
    try {
      const value = await configManager.getOptionalConfig<ProxyConfig>('ai.proxy');
      if (!scope.isCurrent()) return;
      const next = normalizeProxy(value);
      setCommitted(next);
      setDraft(next);
    } catch (error) {
      log.error('Failed to load proxy settings', error);
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!seed.loaded) {
      void loadProxy();
    }
  }, [loadProxy, seed.loaded]);

  const isDirty = !sameProxy(committed, draft);
  const trimmedUrl = draft.url.trim();
  const isUrlMalformed = draft.enabled && trimmedUrl.length > 0 && !isValidProxyUrl(trimmedUrl);
  const isInvalid = draft.enabled && (!trimmedUrl || isUrlMalformed);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (saving || isInvalid) return false;
    if (!isDirty) return true;
    const scope = getActiveSurfaceScope();
    setSaving(true);
    setSaveError(null);
    const payload: ProxyConfig = {
      enabled: draft.enabled,
      url: draft.url.trim(),
      username: draft.username?.trim() || undefined,
      password: draft.password || undefined,
    };
    try {
      await configManager.setConfig('ai.proxy', payload);
      if (!scope.isCurrent()) return false;
      const saved = normalizeProxy(payload);
      setCommitted(saved);
      // Confirm only the submitted snapshot. A newer edit still belongs to the user.
      setDraft(current => current === draft ? saved : current);
      notification.success(t('proxy.saveSuccess'));
      return true;
    } catch (error) {
      if (!scope.isCurrent()) return false;
      const msg = error instanceof Error ? error.message : t('messages.saveFailed');
      log.error('Failed to save proxy settings', error);
      setSaveError(msg);
      return false;
    } finally {
      if (scope.isCurrent()) setSaving(false);
    }
  }, [draft, isDirty, isInvalid, notification, saving, t]);

  useSettingsDraft({
    id: 'application.network.proxy',
    pageId: 'application.network',
    label: tDefault('sections.proxy'),
    dirty: isDirty || saving,
    saving,
    save: handleSave,
    discard: () => {
      if (saving) return;
      setDraft(committed);
      setSaveError(null);
    },
  });

  const handleValidateUrl = useCallback(() => {
    if (!draft.enabled) {
      notification.info(tSettings('networkProxy.directMode', { defaultValue: '当前未启用代理（直连模式）' }));
      return;
    }
    if (!trimmedUrl || isUrlMalformed) {
      notification.error(tSettings('networkProxy.invalidUrl', { defaultValue: '代理地址需以 http://、https:// 或 socks5:// 开头' }));
      return;
    }
    notification.success(tSettings('networkProxy.urlValid', { url: trimmedUrl, defaultValue: `代理格式校验通过：${trimmedUrl}` }));
  }, [draft.enabled, isUrlMalformed, notification, tSettings, trimmedUrl]);

  return (
    <SettingsPage pageId="application.network">
      {loading ? (
        <ConfigLoadingState label={t('messages.loading')} rows={4} />
      ) : loadFailed ? (
        <ConfigRetryState message={t('messages.loadFailed')} retryLabel={t('actions.retry', { defaultValue: '重试' })} onRetry={() => void loadProxy()} />
      ) : (
        <>
          <ConfigPageSection
            title={tDefault('sections.proxy')}
            description={tSettings('networkProxy.description', { defaultValue: '支持 HTTP / HTTPS / SOCKS5 代理，修改后自动应用于模型与网络请求' })}
            extra={(
              <Button size="sm" variant="outline" onClick={handleValidateUrl}>
                {tSettings('networkProxy.checkFormat', { defaultValue: '校验配置' })}
              </Button>
            )}
          >
            <ConfigPageRow label={t('proxy.enable')} align="center">
              <Switch
                checked={draft.enabled}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((prev) => ({ ...prev, enabled: event.target.checked }));
                }}
              />
            </ConfigPageRow>
            <ConfigPageRow
              label={t('proxy.url')}
              description={isUrlMalformed
                ? tSettings('networkProxy.invalidUrl', { defaultValue: '代理地址需以 http://、https:// 或 socks5:// 开头' })
                : t('proxy.urlHint')}
              align="center"
            >
              <Input
                size="sm"
                value={draft.url}
                placeholder={t('proxy.urlPlaceholder')}
                disabled={!draft.enabled}
                onChange={(event) => {
                  setSaveError(null);
                  setDraft((prev) => ({ ...prev, url: event.target.value }));
                }}
              />
            </ConfigPageRow>

            <Disclosure id={authAnchor} open={authOpen} onOpenChange={setAuthOpen} summary={tSettings('networkProxy.authDisclosure', { defaultValue: '高级：代理认证凭据（仅企业内网代理需要）' })}>
              <ConfigPageRow label={t('proxy.username')} align="center">
                <Input
                  size="sm"
                  value={draft.username ?? ''}
                  placeholder={t('proxy.usernamePlaceholder')}
                  disabled={!draft.enabled}
                  onChange={(event) => {
                    setSaveError(null);
                    setDraft((prev) => ({ ...prev, username: event.target.value }));
                  }}
                />
              </ConfigPageRow>
              <ConfigPageRow label={t('proxy.password')} align="center">
                <Input
                  size="sm"
                  type="password"
                  value={draft.password ?? ''}
                  placeholder={t('proxy.passwordPlaceholder')}
                  disabled={!draft.enabled}
                  onChange={(event) => {
                    setSaveError(null);
                    setDraft((prev) => ({ ...prev, password: event.target.value }));
                  }}
                />
              </ConfigPageRow>
            </Disclosure>

            <ConfigActionBar
              status={saving ? 'saving' : saveError ? 'error' : isDirty ? 'unsaved' : 'saved'}
              statusMessage={saveError ?? undefined}
              saving={saving}
              saveDisabled={isInvalid || !isDirty}
              discardDisabled={saving || !isDirty}
              saveLabel={t('proxy.save')}
              onSave={() => void handleSave()}
              onDiscard={() => {
                setSaveError(null);
                setDraft(committed);
              }}
            />
          </ConfigPageSection>
        </>
      )}
    </SettingsPage>
  );
};

export default NetworkProxySettingsPage;
