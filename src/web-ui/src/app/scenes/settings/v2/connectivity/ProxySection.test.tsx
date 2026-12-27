// @vitest-environment jsdom
import { act, type ComponentProps, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getSettingsDraftSnapshot, requestAllSettingsDraftsExit, resetSettingsDraftRegistryForTests,
  saveAndContinueSettingsNavigation,
} from '@/infrastructure/config/settingsDraftRegistry';
import type { ProxyConfig } from '@/infrastructure/config/types';
import { parseProxyUrl, ProxySection } from './ProxySection';

const config = vi.hoisted(() => ({
  hasCachedConfig: () => true,
  getCachedConfig: vi.fn(), getOptionalConfig: vi.fn(), setConfig: vi.fn(),
  watch: () => () => undefined,
}));
const notify = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
vi.mock('@/infrastructure/config/services/ConfigManager', () => ({ configManager: config }));
vi.mock('@/infrastructure/api/service-api/ConfigV2API', () => ({
  isUnsupportedRpcError: () => true,
  patchConfigV2: async () => { throw new Error('Method not found: patch_config'); },
}));
vi.mock('@/shared/notification-system', () => ({ useNotification: () => notify }));
vi.mock('@/infrastructure/peer-device/deviceSurface', () => {
  const scope = { epoch: 1, isCurrent: () => true, assertCurrent: () => undefined };
  return { getActiveSurfaceScope: () => scope, onSurfaceActivated: () => () => undefined };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en-US' } }) }));
vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    i18n: { language: 'en-US' },
    t: (key: string, params?: Record<string, unknown>) => params ? { key, params } : key,
  }),
}));
vi.mock('@/infrastructure/config/components/common', () => ({
  ConfigMessage: ({ message }: { message: { text: string } }) => <div role="alert">{message.text}</div>,
  ConfigLoadingState: () => null, ConfigRetryState: () => null,
}));
// Keep the real rows, dialog controller, draft registry and commit hooks; omit portal and styling.
vi.mock('@openbitfun/ui', () => {
  const wrap = ({ children }: PropsWithChildren) => <>{children}</>;
  return {
    Tooltip: wrap, Field: wrap, DialogHeader: wrap, DialogBody: wrap, DialogTitle: wrap, DialogFooter: wrap,
    Dialog: ({ children }: PropsWithChildren) => <div role="dialog">{children}</div>, DialogClose: () => null,
    Button: ({ children, disabled, onClick }: ComponentProps<'button'>) =>
      <button disabled={disabled} onClick={onClick}>{children}</button>,
    Input: ({ size: _size, ...props }: ComponentProps<'input'>) => <input {...props} />,
    Switch: (props: ComponentProps<'input'>) => <input type="checkbox" {...props} />,
  };
});

describe('parseProxyUrl', () => {
  it.each([
    ['  HTTP://proxy.example:8080  ', 'http:', 'proxy.example:8080'],
    ['https://user:p%40ss@proxy.example:443/path?q=1', 'https:', 'proxy.example'],
    ['socks5://127.0.0.1:1080', 'socks5:', '127.0.0.1:1080'],
    ['SOCKS5H://[::1]:65535', 'socks5h:', '[::1]:65535'],
  ])('accepts %s', (text, protocol, host) => {
    expect(parseProxyUrl(text)).toMatchObject({ protocol, host });
  });

  it.each([
    '', 'proxy.example:80', 'http:proxy.example', 'http:///proxy.example', 'http://?missing',
    'https://user@', 'https://proxy.example\\@other', 'http://pro\nxy.example', 'http://two hosts',
    'file://proxy.example', 'socks4://proxy.example', 'socks5://:1080', 'socks5h://[::1]:0',
    'http://proxy.example:000', 'https://proxy.example:65536', 'http://proxy.example:80x',
  ])('rejects malformed or unsupported address %j', text => {
    expect(parseProxyUrl(text)).toBeNull();
  });
});

describe('ProxySection', () => {
  let host: HTMLDivElement;
  let root: Root;
  let stored: ProxyConfig;
  const input = (selector: string) => host.querySelector<HTMLInputElement>(selector)!;
  const url = () => input('[aria-label="proxy.url"]');
  const enabled = () => input('[aria-label="proxy.enable"]');
  const button = (label: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!;
  const dialog = () => host.querySelector('[role="dialog"]');
  const save = () => act(async () => button('remoteDevices.actions.save').click());

  function edit(field: HTMLInputElement, text: string) {
    act(() => {
      field.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    stored = { enabled: false, url: 'http://old.example', username: 'alice', password: 'stored-secret' };
    config.getCachedConfig.mockImplementation(() => stored);
    config.getOptionalConfig.mockImplementation(async () => stored);
    config.setConfig.mockImplementation(async (_path: string, next: ProxyConfig) => { stored = next; });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    resetSettingsDraftRegistryForTests();
    vi.unstubAllGlobals();
  });

  it('passes only the scheme and authority without userinfo to the format notification', () => {
    stored.url = 'socks5h://user:private@[::1]:1080/secret?token=hidden#fragment';
    act(() => root.render(<ProxySection />));
    act(() => button('networkProxy.checkFormat').click());
    expect(notify.success.mock.calls).toEqual([[
      { key: 'networkProxy.urlValid', params: { url: 'socks5h://[::1]:1080' } },
    ]]);
    expect(config.setConfig).not.toHaveBeenCalled();
  });

  it('does not enable the previous URL behind an invalid draft; Escape restores it without writing', async () => {
    act(() => root.render(<ProxySection />));
    edit(url(), 'https:///invalid');
    await act(async () => { url().blur(); enabled().click(); });
    expect(enabled().checked).toBe(false);
    expect(url().getAttribute('aria-invalid')).toBe('true');
    expect(url().value).toBe('https:///invalid');
    expect(requestAllSettingsDraftsExit(vi.fn())).toBe(false);
    act(() => {
      url().focus();
      url().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(url().value).toBe(stored.url);
    expect(url().getAttribute('aria-invalid')).toBe('false');
    expect(config.setConfig).not.toHaveBeenCalled();
  });

  it('saves a valid dirty URL once before enabling and merges freshly read credentials', async () => {
    act(() => root.render(<ProxySection />));
    edit(url(), '  https://new.example:8443  ');
    stored = { ...stored, password: 'rotated' };
    const next = { ...stored, url: 'https://new.example:8443' };
    await act(async () => { url().blur(); enabled().click(); });
    expect(config.setConfig.mock.calls).toEqual([
      ['ai.proxy', next], ['ai.proxy', { ...next, enabled: true }],
    ]);
    expect(enabled().checked).toBe(true);
    expect(requestAllSettingsDraftsExit(vi.fn())).toBe(true);
  });

  it('serializes a disable click behind an unfinished Enter/blur write instead of restoring the old URL', async () => {
    stored.enabled = true;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    config.setConfig.mockImplementationOnce(async (_path: string, next: ProxyConfig) => {
      await gate;
      stored = next;
    });
    act(() => root.render(<ProxySection />));
    edit(url(), 'http://new.example');
    await act(async () => {
      url().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      enabled().click();
    });
    expect(config.getOptionalConfig.mock.calls).toEqual([['ai.proxy']]);
    expect(config.setConfig).toHaveBeenCalledOnce();
    expect(enabled().disabled).toBe(true);
    await act(async () => release());
    expect(config.setConfig).toHaveBeenCalledTimes(2);
    expect(stored).toMatchObject({ enabled: false, url: 'http://new.example' });
  });

  it('keeps a saved password out of the editor and preserves a concurrent rotation on rename via leave guard', async () => {
    act(() => root.render(<ProxySection />));
    act(() => button('Edit credentials').click());
    const password = input('[type="password"]');
    expect(password.value).toBe('');
    expect(password.autocomplete).toBe('new-password');
    expect(host.innerHTML).not.toContain('stored-secret');
    expect(button('remoteDevices.actions.save').disabled).toBe(true);
    edit(input('[placeholder="proxy.usernamePlaceholder"]'), '  bob  ');
    stored = { ...stored, password: 'rotated' };
    const expected = { ...stored, username: 'bob' };
    act(() => button('remoteDevices.actions.cancel').click());
    expect(getSettingsDraftSnapshot().pendingNavigation?.resourceIds).toEqual(['application.network.proxy.auth']);
    expect(config.setConfig).not.toHaveBeenCalled();
    await act(async () => { expect(await saveAndContinueSettingsNavigation()).toBe(true); });
    expect(config.setConfig.mock.calls).toEqual([['ai.proxy', expected]]);
    expect(dialog()).toBeNull();
  });

  it('explicit removal overrides a typed replacement and leaves the username intact', async () => {
    act(() => root.render(<ProxySection />));
    act(() => button('Edit credentials').click());
    edit(input('[type="password"]'), 'replacement');
    act(() => input('[role="dialog"] [type="checkbox"]').click());
    expect(input('[type="password"]').disabled).toBe(true);
    await save();
    expect(config.setConfig).toHaveBeenCalledOnce();
    expect(stored.username).toBe('alice');
    expect(stored.password).toBeUndefined();
  });

  it('redacts transport errors, retains the failed draft and accepts a retry with verbatim password', async () => {
    config.setConfig.mockRejectedValueOnce(new Error('bridge payload: stored-secret'));
    act(() => root.render(<ProxySection />));
    act(() => button('Edit credentials').click());
    edit(input('[type="password"]'), ' new secret ');
    await save();
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('messages.saveFailed');
    expect(host.textContent).not.toContain('stored-secret');
    expect(input('[type="password"]').value).toBe(' new secret ');
    await save();
    expect(config.setConfig).toHaveBeenCalledTimes(2);
    expect(stored.password).toBe(' new secret ');
    expect(dialog()).toBeNull();
  });
});
