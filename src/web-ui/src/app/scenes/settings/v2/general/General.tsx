import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Select, Switch } from '@openbitfun/ui';
import { systemAPI, type CloseBehavior } from '@/infrastructure/api/service-api/SystemAPI';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useLanguageSelector } from '@/infrastructure/i18n';
import type { LocaleId } from '@/infrastructure/i18n/types';
import { isDesktopRuntime, isMacOSDesktopRuntime } from '@/infrastructure/runtime';
import { labels } from '../../catalog/labels';
import { useSettingsApply } from '../../hooks/useSettingsApply';
import { SettingsRow, SettingsRowGroup } from '../primitives';

const closePath = 'app.close_button_behavior';
const defaultClose: CloseBehavior = 'minimize_to_tray';
const readClose = async () => (await configManager.getOptionalConfig<CloseBehavior>(closePath)) ?? defaultClose;

async function writeClose(next: CloseBehavior) {
  await configManager.setConfig(closePath, next);
  configManager.clearCache();
}

function notification(path: string) {
  return {
    path,
    read: async () => (await configManager.getOptionalConfig<boolean>(path)) !== false,
    write: (next: boolean) => configManager.setConfig(path, next),
  };
}

const completion = notification('app.notifications.dialog_completion_notify');
const permission = notification('app.notifications.permission_request_notify');
const readLogin = () => systemAPI.getLaunchAtLoginEnabled();
const readSleep = () => systemAPI.getPreventSleepEnabled();

type Messages = 'launchAtLogin' | 'preventSleep' | 'windowBehavior' | 'notifications';

// A failed read must never expose a writable fallback. Retry only the affected row.
function usePreference<T extends boolean | CloseBehavior>(
  initial: T | undefined, fallback: T, read: () => Promise<T>,
  write: (next: T) => Promise<unknown>, messages: Messages,
) {
  const { t } = useTranslation('settings/application');
  const [value, setValue] = useState(initial);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const setting = useSettingsApply<T>({ value: value ?? fallback, onCommit: write });

  useEffect(() => {
    if (value !== undefined) return;
    let active = true;
    async function load() {
      try {
        const result = await read();
        if (active) setValue(result);
      } catch {
        if (active) setFailed(true);
      }
    }
    void load();
    return () => { active = false; };
  }, [value, read, attempt]);

  const ready = value !== undefined;
  const feedback = ready ? {
    ...setting,
    error: setting.error === null ? null : t(`${messages}.messages.saveFailed`),
  } : {
    pending: !failed,
    saved: false,
    error: failed ? t(`${messages}.messages.loadFailed`) : null,
    retry: () => {
      setFailed(false);
      setAttempt(count => count + 1);
    },
  };
  return { setting, ready, feedback, loading: !ready && !failed ? t(`${messages}.messages.loading`) : null };
}

function LanguageRow() {
  const { t } = useTranslation('settings/application');
  const { currentLanguage, supportedLocales, selectLanguage, isChanging } = useLanguageSelector();
  const language = useSettingsApply<LocaleId>({ value: currentLanguage, onCommit: selectLanguage });
  return (
    <SettingsRow id="general.language" feedback={language}>
      <Select size="sm" value={language.value} disabled={isChanging || language.pending}
        aria-label={t('appearance.language')} placeholder={t('appearance.language')}
        data-testid="appearance-language-select"
        options={supportedLocales.map(locale => ({
          value: locale.id, label: locale.nativeName, testId: 'appearance-language-option',
          testAttributes: { 'data-locale-id': locale.id },
        }))}
        onValueChange={value => void language.apply(String(value) as LocaleId)} />
    </SettingsRow>
  );
}

function CloseBehaviorRow() {
  const { t, i18n } = useTranslation('settings/application');
  const seed = useConfigSeed([closePath]);
  const initial = seed.loaded ? seed.get<CloseBehavior | null>(closePath, null) ?? defaultClose : undefined;
  const { setting, ready, feedback, loading } = usePreference<CloseBehavior>(
    initial, defaultClose, readClose, writeClose, 'windowBehavior',
  );
  return (
    <SettingsRow id="general.closeBehavior" feedback={feedback} description={t('windowBehavior.closeButtonDescription')}>
      {ready ? (
        <Select size="sm" value={setting.value} disabled={setting.pending}
          aria-label={labels(i18n.language)['general.closeBehavior']}
          onValueChange={value => void setting.apply(value as CloseBehavior)}
          options={[
            { value: 'quit', label: t('windowBehavior.options.quit') },
            { value: 'minimize_to_tray', label: t('windowBehavior.options.minimizeToTray') },
            { value: 'ask', label: t('windowBehavior.options.ask') },
          ]} />
      ) : loading}
    </SettingsRow>
  );
}

type ToggleProps = {
  id: 'general.launchAtLogin' | 'general.preventSleep' | 'general.desktopNotify' | 'general.permissionNotify';
  description: string;
  messages: Messages;
  initial?: boolean;
  read: () => Promise<boolean>;
  write: (next: boolean) => Promise<unknown>;
};

function ToggleRow({ id, description, messages, initial, read, write }: ToggleProps) {
  const { i18n } = useTranslation('settings');
  const { setting, ready, feedback, loading } = usePreference<boolean>(initial, false, read, write, messages);
  return (
    <SettingsRow id={id} width="switch" feedback={feedback} description={description}>
      {ready ? (
        <Switch aria-label={labels(i18n.language)[id]} checked={setting.value} disabled={setting.pending}
          onChange={event => void setting.apply(event.target.checked)} />
      ) : loading}
    </SettingsRow>
  );
}

export default function General() {
  const { t } = useTranslation('settings/application');
  const desktop = isDesktopRuntime();
  const seed = useConfigSeed([completion.path, permission.path]);
  const notifyValue = (path: string) => seed.loaded ? seed.get<boolean | null>(path, true) !== false : undefined;
  return (
    <>
      <SettingsRowGroup title={t('appearance.interfaceTitle')}>
        <LanguageRow />
      </SettingsRowGroup>
      {desktop && (
        <SettingsRowGroup title={t('applicationGroups.startup.title')}>
          <ToggleRow id="general.launchAtLogin" messages="launchAtLogin" description={t('launchAtLogin.toggleDescription')}
            read={readLogin} write={next => systemAPI.setLaunchAtLoginEnabled(next)} />
          <ToggleRow id="general.preventSleep" messages="preventSleep" description={t('preventSleep.toggleDescription')}
            read={readSleep} write={next => systemAPI.setPreventSleepEnabled(next)} />
        </SettingsRowGroup>
      )}
      <SettingsRowGroup title={t('applicationGroups.windowAndNotifications.title')}>
        {desktop && !isMacOSDesktopRuntime() && <CloseBehaviorRow />}
        <ToggleRow id="general.desktopNotify" messages="notifications" description={t('notifications.dialogCompletion.description')}
          initial={notifyValue(completion.path)} read={completion.read} write={completion.write} />
        <ToggleRow id="general.permissionNotify" messages="notifications" description={t('notifications.permissionRequest.description')}
          initial={notifyValue(permission.path)} read={permission.read} write={permission.write} />
      </SettingsRowGroup>
    </>
  );
}
