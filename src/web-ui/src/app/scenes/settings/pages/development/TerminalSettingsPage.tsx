import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { createSettingsReadCache } from '@/infrastructure/config/services/SettingsReadCache';
import '@/app/scenes/settings/pages/shared/ApplicationSettings.scss';
import { ConfigLoadingState, ConfigMessage, ConfigPageRow, ConfigPageSection, ConfigRetryState } from '@/infrastructure/config/components/common';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { createLogger } from '@/shared/utils/logger';
import { getTerminalService } from '@/tools/terminal/services';
import type { ShellInfo } from '@/tools/terminal/types/session';
import { Combobox, Disclosure, Input, NumberInput, Select, Switch, type ComboboxOption } from '@openbitfun/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPage } from '../shared/SettingsPage';
import { settingsCopy } from '../shared/settingsCopy';

const shellInventory = createSettingsReadCache<ShellInfo[]>();
const log = createLogger('TerminalSettingsPage');
const AUTO_DETECT_SHELL_VALUE = '__auto_detect_shell__';

interface RawTerminalConfig {
  default_shell?: string;
  font_size?: number;
  font_family?: string;
  cursor_blink?: boolean;
  cursor_style?: 'block' | 'underline' | 'bar';
  scrollback?: number;
}

type TerminalShellOption = ComboboxOption & {
  shell?: ShellInfo;
};

function TerminalSection() {
  const { t, i18n } = useTranslation('settings/application');
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const seed = useConfigSeed(['terminal']);
  const seeded = seed.get<RawTerminalConfig | null>('terminal', null);
  const [cachedRuntime] = useState(() => shellInventory.peek());
  const editRevision = useRef(0);
  const lastSavedFontFamilyRef = useRef(seeded?.font_family ?? '');
  const messageTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const hasLoaded = useRef(seed.loaded && cachedRuntime !== undefined);

  const [defaultShell, setDefaultShell] = useState<string>(seeded?.default_shell ?? '');
  const [fontFamily, setFontFamily] = useState<string>(seeded?.font_family ?? '');
  const [fontSize, setFontSize] = useState<number>(seeded?.font_size ?? 14);
  const [cursorStyle, setCursorStyle] = useState<'block' | 'underline' | 'bar'>(seeded?.cursor_style ?? 'block');
  const [cursorBlink, setCursorBlink] = useState<boolean>(seeded?.cursor_blink ?? true);
  const [scrollback, setScrollback] = useState<number>(seeded?.scrollback ?? 10000);

  const [availableShells, setAvailableShells] = useState<ShellInfo[]>((cachedRuntime ?? []).filter(shell => shell.available));
  const [loading, setLoading] = useState(!hasLoaded.current);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (messageTimerRef.current !== null) {
        window.clearTimeout(messageTimerRef.current);
        messageTimerRef.current = null;
      }
    };
  }, []);

  const showMessage = useCallback((type: 'success' | 'error' | 'info', text: string) => {
    if (!mountedRef.current) return;
    setMessage({ type, text });
    if (messageTimerRef.current !== null) {
      window.clearTimeout(messageTimerRef.current);
    }
    messageTimerRef.current = window.setTimeout(() => {
      messageTimerRef.current = null;
      if (mountedRef.current) setMessage(null);
    }, 3000);
  }, []);

  const loadData = useCallback(async () => {
    const revision = editRevision.current;
    try {
      setLoading(!hasLoaded.current);
      setLoadFailed(false);

      const [terminalConfig, shells] = await Promise.all([
        configManager.getConfig<RawTerminalConfig>('terminal'),
        shellInventory.read(() => getTerminalService().getAvailableShells()),
      ]);
      if (!mountedRef.current) return;

      if (revision === editRevision.current) {
        const nextFontFamily = terminalConfig?.font_family ?? '';
        lastSavedFontFamilyRef.current = nextFontFamily;
        setDefaultShell(terminalConfig?.default_shell || '');
        setFontFamily(nextFontFamily);
        setFontSize(terminalConfig?.font_size ?? 14);
        setCursorStyle(terminalConfig?.cursor_style ?? 'block');
        setCursorBlink(terminalConfig?.cursor_blink ?? true);
        setScrollback(terminalConfig?.scrollback ?? 10000);
      }

      setAvailableShells(shells.filter((s) => s.available));
      hasLoaded.current = true;
    } catch (error) {
      log.error('Failed to load terminal config data', error);
      if (!mountedRef.current) return;
      setLoadFailed(true);
      if (hasLoaded.current) setMessage({ type: 'error', text: t('terminal.messages.loadFailed') });
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const saveField = useCallback(async <K extends keyof RawTerminalConfig>(field: K, value: RawTerminalConfig[K]) => {
    editRevision.current += 1;
    setSaving(true);
    try {
      await configManager.setConfig(`terminal.${field}`, value);
      if (field === 'font_family') {
        lastSavedFontFamilyRef.current = typeof value === 'string' ? value : '';
      }
      showMessage('success', t('terminal.messages.updated'));
    } catch (error) {
      log.error('Failed to save terminal field', { field, value, error });
      showMessage('error', t('terminal.messages.saveFailed'));
      if (mountedRef.current) void loadData();
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  }, [loadData, showMessage, t]);

  const shellOptions = useMemo<TerminalShellOption[]>(
    () => [
      { value: AUTO_DETECT_SHELL_VALUE, label: t('terminal.controls.autoDetect') },
      ...availableShells.map((shell) => ({
        value: shell.path,
        label: shell.name,
        shell,
      })),
    ],
    [availableShells, t],
  );

  const selectedShell = useMemo(
    () =>
      availableShells.find((shell) => shell.path === defaultShell) ??
      availableShells.find((shell) => shell.shellType === defaultShell),
    [availableShells, defaultShell],
  );
  const selectedShellValue = selectedShell?.path ?? (defaultShell || AUTO_DETECT_SHELL_VALUE);
  const shouldShowCmdFallbackNotice = selectedShell?.shellType === 'Cmd' || defaultShell === 'Cmd';

  if (loading) {
    return <ConfigLoadingState label={t('terminal.messages.loading')} />;
  }

  if (loadFailed && !hasLoaded.current) {
    return (
      <ConfigRetryState
        message={t('terminal.messages.loadFailed')}
        retryLabel={t('common.retry')}
        onRetry={() => void loadData()}
      />
    );
  }

  return (
    <div className="openbitfun-terminal-config" data-openbitfun-component="application-settings" data-openbitfun-part="terminal">
      <div className="openbitfun-terminal-config__content">
        <ConfigMessage message={message} />

        <ConfigPageSection title={t('terminal.sections.terminal')}>
          <ConfigPageRow
            label={t('terminal.sections.defaultTerminal')}
            description={t(shouldShowCmdFallbackNotice
              ? 'terminal.sections.terminalHintWithCmdFallback'
              : 'terminal.controls.description')}
            align="center"
          >
            {availableShells.length > 0 ? (
              <Combobox
                size="sm"
                value={selectedShellValue}
                onValueChange={(v) => {
                  const next = v === AUTO_DETECT_SHELL_VALUE ? '' : String(v);
                  setDefaultShell(next);
                  void saveField('default_shell', next);
                }}
                options={shellOptions}
                placeholder={t('terminal.controls.placeholder')}
                disabled={saving}
              />
            ) : (
              <div className="openbitfun-terminal-config__no-shells">{t('terminal.controls.noShells')}</div>
            )}
          </ConfigPageRow>

          <ConfigPageRow label={s('Terminal font', '终端字体', '終端機字型')} description={s('Leave blank to use system monospace font', '留空则跟随系统等宽字体', '留空則跟隨系統等寬字型')} align="center">
            <Input
              size="sm"
              value={fontFamily}
              disabled={saving}
              placeholder="Cascadia Code, Fira Code"
              onChange={(e) => setFontFamily(e.target.value)}
              onBlur={() => {
                const next = fontFamily.trim();
                if (next !== lastSavedFontFamilyRef.current) {
                  void saveField('font_family', next);
                }
              }}
            />
          </ConfigPageRow>

          <ConfigPageRow label={s('Terminal font size', '终端字号', '終端機字型大小')} align="center">
            <NumberInput
              size="sm"
              variant="compact"
              value={fontSize}
              min={10}
              max={28}
              step={1}
              unit="px"
              disabled={saving}
              onValueChange={(val) => {
                const next = Math.round(val);
                setFontSize(next);
                void saveField('font_size', next);
              }}
            />
          </ConfigPageRow>

          <ConfigPageRow label={s('Cursor style', '光标样式', '游標樣式')} align="center">
            <Select
              size="sm"
              value={cursorStyle}
              disabled={saving}
              options={[
                { value: 'block', label: s('Block', '方块 (Block)', '方塊 (Block)') },
                { value: 'bar', label: s('Bar', '竖线 (Bar)', '直線 (Bar)') },
                { value: 'underline', label: s('Underline', '下划线 (Underline)', '底線 (Underline)') },
              ]}
              onValueChange={(val) => {
                const next = String(Array.isArray(val) ? val[0] : val) as 'block' | 'underline' | 'bar';
                setCursorStyle(next);
                void saveField('cursor_style', next);
              }}
            />
          </ConfigPageRow>

          <ConfigPageRow label={s('Cursor blink', '光标闪烁', '游標閃爍')} align="center">
            <Switch
              checked={cursorBlink}
              disabled={saving}
              onChange={(e) => {
                const next = e.target.checked;
                setCursorBlink(next);
                void saveField('cursor_blink', next);
              }}
            />
          </ConfigPageRow>
        </ConfigPageSection>

        <Disclosure summary={s('Advanced buffer settings', '高级缓冲设置', '進階緩衝設定')}>
          <ConfigPageSection title={s('Scrollback buffer', '历史回滚缓冲', '歷史捲動緩衝')}>
            <ConfigPageRow label={s('Scrollback lines', '回滚行数（Scrollback）', '捲動行數（Scrollback）')} description={s('Maximum output history lines kept by the terminal', '终端保留的最大输出历史行数', '終端機保留的最大輸出歷史行數')} align="center">
              <NumberInput
                size="sm"
                variant="compact"
                value={scrollback}
                min={500}
                max={100000}
                step={1000}
                disabled={saving}
                onValueChange={(val) => {
                  const next = Math.round(val);
                  setScrollback(next);
                  void saveField('scrollback', next);
                }}
              />
            </ConfigPageRow>
          </ConfigPageSection>
        </Disclosure>
      </div>
    </div>
  );
}

function TerminalSettingsPage({ embedded = false }: Partial<SettingsPageProps> & { embedded?: boolean }) {
  return <SettingsPage pageId="development.terminal" embedded={embedded} data-openbitfun-component="application-settings" data-openbitfun-part="root"><TerminalSection /></SettingsPage>;
}

export default TerminalSettingsPage;
