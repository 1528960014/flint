// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import General from './General';

const api = vi.hoisted(() => ({
  getLaunchAtLoginEnabled: vi.fn(), setLaunchAtLoginEnabled: vi.fn(),
  getPreventSleepEnabled: vi.fn(), setPreventSleepEnabled: vi.fn(),
}));
const config = vi.hoisted(() => ({
  getOptionalConfig: vi.fn(), setConfig: vi.fn(), clearCache: vi.fn(),
  hasCachedConfig: vi.fn(), getCachedConfig: vi.fn(),
}));
const runtime = vi.hoisted(() => ({ desktop: true, mac: false, selectLanguage: vi.fn() }));
vi.mock('@/infrastructure/runtime', () => ({
  isDesktopRuntime: () => runtime.desktop,
  isMacOSDesktopRuntime: () => runtime.mac,
}));
vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({ systemAPI: api }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: config }));
vi.mock('@/infrastructure/i18n', () => ({
  useLanguageSelector: () => ({
    currentLanguage: 'en-US', isChanging: false, selectLanguage: runtime.selectLanguage,
    supportedLocales: [{ id: 'en-US', nativeName: 'English' }, { id: 'zh-TW', nativeName: '繁體中文' }],
  }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('@openbitfun/ui', () => ({
  Tooltip: () => null,
  Switch: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="checkbox" {...props} />,
  Select: ({ value, options, disabled, onValueChange }: {
    value: string; options: { value: string; label: string }[]; disabled: boolean; onValueChange: (id: string) => void;
  }) => options.map(option => (
    <button type="button" key={option.value} data-option={option.value} disabled={disabled}
      aria-pressed={value === option.value} onClick={() => onValueChange(option.value)}>{option.label}</button>
  )),
}));

const closePath = 'app.close_button_behavior';
const completion = 'app.notifications.dialog_completion_notify';
const permission = 'app.notifications.permission_request_notify';
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  runtime.desktop = true;
  runtime.mac = false;
  api.getLaunchAtLoginEnabled.mockResolvedValue(false);
  api.getPreventSleepEnabled.mockResolvedValue(true);
  config.getOptionalConfig.mockResolvedValue(undefined);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render() {
  await act(async () => { root.render(<General />); });
}
function row(name: string) {
  return host.querySelector<HTMLElement>(`[data-setting-row="general.${name}"]`)!;
}
function toggle(name: string) {
  return row(name).querySelector<HTMLInputElement>('input')!;
}
async function click(name: string, selector = 'input') {
  await act(async () => { row(name).querySelector<HTMLElement>(selector)!.click(); });
}

describe('General', () => {
  it('renders only the six preferences and commits each one through its own backend', async () => {
    await render();
    expect(Array.from(host.querySelectorAll('[data-setting-row]'), item => item.getAttribute('data-setting-row'))).toEqual([
      'general.language', 'general.launchAtLogin', 'general.preventSleep', 'general.closeBehavior',
      'general.desktopNotify', 'general.permissionNotify',
    ]);
    expect(row('closeBehavior').querySelector('[aria-pressed="true"]')?.getAttribute('data-option')).toBe('minimize_to_tray');
    expect(toggle('desktopNotify').checked).toBe(true);
    expect(toggle('permissionNotify').checked).toBe(true);
    await click('language', '[data-option="zh-TW"]');
    expect(runtime.selectLanguage).toHaveBeenCalledWith('zh-TW');
    await click('launchAtLogin');
    await click('preventSleep');
    expect(api.setLaunchAtLoginEnabled).toHaveBeenCalledWith(true);
    expect(api.setPreventSleepEnabled).toHaveBeenCalledWith(false);
    await click('closeBehavior', '[data-option="ask"]');
    expect(config.setConfig).toHaveBeenCalledWith(closePath, 'ask');
    expect(config.clearCache).toHaveBeenCalledTimes(1);
    await click('desktopNotify');
    expect(toggle('permissionNotify').checked).toBe(true);
    await click('permissionNotify');
    expect(config.setConfig).toHaveBeenCalledWith(completion, false);
    expect(config.setConfig).toHaveBeenCalledWith(permission, false);
    expect(row('permissionNotify').querySelector('[role="status"]')).not.toBeNull();
  });

  it.each([false, true])('skips unsupported reads and controls on web or macOS (desktop=%s)', async desktop => {
    runtime.desktop = desktop;
    runtime.mac = desktop;
    await render();
    expect(row('closeBehavior')).toBeNull();
    expect(config.getOptionalConfig).not.toHaveBeenCalledWith(closePath);
    expect(config.hasCachedConfig).not.toHaveBeenCalledWith(closePath);
    expect(api.getLaunchAtLoginEnabled).toHaveBeenCalledTimes(Number(desktop));
    expect(api.getPreventSleepEnabled).toHaveBeenCalledTimes(Number(desktop));
    expect(Boolean(row('launchAtLogin'))).toBe(desktop);
    expect(Boolean(row('preventSleep'))).toBe(desktop);
    expect(toggle('desktopNotify')).not.toBeNull();
    expect(toggle('permissionNotify')).not.toBeNull();
  });

  it('honors a complete cached snapshot including explicit false without rereading it', async () => {
    config.hasCachedConfig.mockReturnValue(true);
    config.getCachedConfig.mockImplementation((path: string) => path === closePath ? 'quit' : path === permission);
    await render();
    expect(config.getOptionalConfig).not.toHaveBeenCalled();
    expect(row('closeBehavior').querySelector('[data-option="quit"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(toggle('desktopNotify').checked).toBe(false);
    expect(toggle('permissionNotify').checked).toBe(true);
  });

  it('retries a failed read without enabling a fallback or resetting a sibling', async () => {
    api.getPreventSleepEnabled.mockRejectedValueOnce(new Error('offline'));
    config.getOptionalConfig.mockImplementation(async (path: string) => {
      if (path === completion) throw new Error('offline');
      return undefined;
    });
    await render();
    expect(toggle('preventSleep')).toBeNull();
    expect(toggle('desktopNotify')).toBeNull();
    await click('permissionNotify');
    config.getOptionalConfig.mockResolvedValue(false);
    await click('desktopNotify', '[role="alert"] button');
    await click('preventSleep', '[role="alert"] button');
    expect(toggle('desktopNotify').checked).toBe(false);
    expect(toggle('permissionNotify').checked).toBe(false);
    expect(toggle('preventSleep').checked).toBe(true);
    expect(config.getOptionalConfig).toHaveBeenCalledTimes(4);
    expect(api.getLaunchAtLoginEnabled).toHaveBeenCalledTimes(1);
    expect(api.setPreventSleepEnabled).not.toHaveBeenCalled();
  });

  it('optimistically toggles, rolls back a rejected write and retries the requested value', async () => {
    let reject!: (error: Error) => void;
    api.setLaunchAtLoginEnabled.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
    await render();
    await click('launchAtLogin');
    expect(toggle('launchAtLogin').checked).toBe(true);
    expect(toggle('launchAtLogin').disabled).toBe(true);
    await act(async () => { reject(new Error('denied')); });
    expect(toggle('launchAtLogin').checked).toBe(false);
    expect(row('launchAtLogin').textContent).toContain('launchAtLogin.messages.saveFailed');
    await click('launchAtLogin', '[role="alert"] button');
    expect(api.setLaunchAtLoginEnabled.mock.calls).toEqual([[true], [true]]);
    expect(toggle('launchAtLogin').checked).toBe(true);
    expect(row('launchAtLogin').querySelector('[role="alert"]')).toBeNull();
    expect(row('launchAtLogin').querySelector('[role="status"]')).not.toBeNull();
  });
});
