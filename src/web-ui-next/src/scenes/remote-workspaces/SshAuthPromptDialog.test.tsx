import { inspect } from 'node:util';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshAuthPromptDialog, type SshAuthPromptDialogProps } from './SshAuthPromptDialog';
import type { SshConnectReceipt, SshSavedConnection } from './SshDialogInputs';

const saved: SshSavedConnection = {
  id: 'ssh-a', name: 'Demo host', host: 'demo.example.test', port: 2222, username: 'dev',
  authType: { type: 'Password' }, proxyJump: 'jump.example.test', defaultWorkspace: '/project',
};
const authenticated: SshConnectReceipt = { success: true, connectionId: saved.id };
function fixture() {
  return {
    open: true, saved, scopeKey: 'controller:1', interactiveAuth: true,
    onAuthenticate: vi.fn<SshAuthPromptDialogProps['onAuthenticate']>().mockResolvedValue(authenticated),
    onClose: vi.fn<() => void>(),
    onPickKeyPath: vi.fn<NonNullable<SshAuthPromptDialogProps['onPickKeyPath']>>().mockResolvedValue(null),
  };
}
function field(name: string) {
  const el = document.querySelector(`form [name="${name}"]`);
  if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) throw new Error('Missing field: ' + name);
  return el;
}
function change(name: string, value: string) {
  return act(async () => {
    const el = field(name);
    if (el instanceof HTMLSelectElement) {
      el.value = value; el.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
}
function button(label: string) {
  const el = [...document.querySelectorAll('form button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label);
  if (!(el instanceof HTMLButtonElement)) throw new Error('Missing button: ' + label);
  return el;
}
const click = (label: string) => act(async () => button(label).click());
const submit = '认证并连接';
const alertText = () => document.querySelector('[role=alert]')?.textContent;

describe('SSH authentication prompt', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let api: ReturnType<typeof fixture>;
  const show = (patch: Partial<SshAuthPromptDialogProps> = {}) =>
    act(async () => root.render(<SshAuthPromptDialog {...api} {...patch} />));
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    api = fixture();
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it.each([
    { method: 'Password', values: { password: ' fixture:password ' } },
    { method: 'KeyboardInteractive', values: { password: 'fixture:challenge', otp: 'fixture:one-time-code' } },
    { method: 'PrivateKey', values: { passphrase: 'fixture:passphrase' } },
  ] as const)('sends $method secrets only in the request, not in HTML, storage, errors or logs', async ({ method, values }) => {
    const entries = Object.entries(values);
    const logs = (['info', 'log', 'warn', 'error', 'debug', 'trace'] as const).map(key => vi.spyOn(console, key));
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    api.onAuthenticate.mockRejectedValueOnce(new Error(entries.map(([, value]) => value).join(' / ')));
    await show(); await change('authMethod', method);
    if (method === 'PrivateKey') {
      await change('keyPath', '/keys/test'); await change('certificatePath', '/keys/test-cert.pub');
    }
    function expectNoLeak() {
      for (const [, value] of entries) {
        const marker = value.trim();
        expect(document.body.innerHTML).not.toContain(marker);
        expect(JSON.stringify(writes.mock.calls)).not.toContain(marker);
        for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify(storage)).not.toContain(marker);
        for (const log of logs) expect(inspect(log.mock.calls, { depth: null })).not.toContain(marker);
      }
    }
    for (const [name, value] of entries) {
      expect(field(name).type).toBe('password');
      await change(name, value);
      expect(field(name).value).toBe(value);
      expect(field(name).getAttribute('value')).not.toBe(value);
      expectNoLeak();
    }
    await click(submit);
    const auth = method === 'KeyboardInteractive' ? { type: method, responses: [values.password, values.otp] }
      : method === 'PrivateKey' ? { type: method, keyPath: '/keys/test', certificatePath: '/keys/test-cert.pub',
        passphrase: values.passphrase } : { type: method, password: values.password };
    expect(api.onAuthenticate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: saved.id, username: saved.username, host: saved.host, port: saved.port, proxyJump: saved.proxyJump, auth,
    }), expect.any(AbortSignal));
    expect(alertText()).toContain('重新认证未得到确认');
    for (const [name] of entries) expect(field(name).value).toBe('');
    expectNoLeak();
    expect(api.onClose).not.toHaveBeenCalled();
  });

  it('closes only on a matching successful receipt, never on a negative or foreign receipt', async () => {
    api.onAuthenticate.mockResolvedValueOnce({ success: false, error: 'fixture:remote-error' })
      .mockResolvedValueOnce({ success: true, connectionId: 'ssh-b' });
    await show();
    for (let attempt = 0; attempt < 2; attempt++) {
      await change('password', 'fixture:retry'); await click(submit);
      expect(alertText()).toContain('没有确认此连接的认证');
      expect(document.body.textContent).not.toContain('fixture:remote-error');
      expect(api.onClose).not.toHaveBeenCalled();
    }
    await change('password', 'fixture:retry'); await click(submit);
    expect(api.onClose).toHaveBeenCalledOnce(); expect(api.onAuthenticate).toHaveBeenCalledTimes(3);
  });

  it('erases credentials on username and method changes, and clears detached controls on external close', async () => {
    await show(); const original = field('password'); await change('password', 'fixture:old-user');
    await change('username', 'other'); expect(original.value).toBe('');
    await click(submit); expect(api.onAuthenticate).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field('password'));
    await change('password', 'fixture:old-method'); await change('authMethod', 'KeyboardInteractive');
    expect(original.isConnected).toBe(false); expect(original.value).toBe('');
    const otp = field('otp'); await change('otp', 'fixture:detached-code');
    await show({ open: false }); expect(otp.isConnected).toBe(false); expect(otp.value).toBe('');
    await show(); expect(field('password').value).toBe(''); expect(field('username').value).toBe(saved.username);
  });

  it('requires confirmed interactive capability, but permits agent authentication without a password', async () => {
    await show({ interactiveAuth: false });
    for (const method of ['Password', 'KeyboardInteractive']) {
      await change('authMethod', method); expect(button(submit).disabled).toBe(true);
      expect(document.querySelector('input[type=password]')).toBeNull(); await click(submit);
    }
    expect(api.onAuthenticate).not.toHaveBeenCalled();
    await change('authMethod', 'Agent'); await change('keyFingerprint', 'test-fingerprint');
    api.onPickKeyPath.mockResolvedValueOnce('/keys/fallback');
    await click('选择备用私钥路径（可选）'); expect(field('fallbackKeyPath').value).toBe('/keys/fallback');
    expect(api.onPickKeyPath).toHaveBeenCalledExactlyOnceWith('fallbackKey', expect.any(AbortSignal));
    await click(submit);
    expect(api.onAuthenticate.mock.calls[0]![0].auth).toEqual({
      type: 'Agent', keyFingerprint: 'test-fingerprint', fallbackKeyPath: '/keys/fallback',
    });
  });

  it('blocks duplicate submissions and ignores the old auth completion after changing scope', async () => {
    let finish!: (receipt: SshConnectReceipt) => void;
    api.onAuthenticate.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await show(); await change('password', 'fixture:old-auth'); await click(submit);
    const signal = api.onAuthenticate.mock.calls[0]![1];
    expect(button(submit).disabled).toBe(true); expect(button('取消').disabled).toBe(true);
    await click(submit); await click('取消'); expect(api.onAuthenticate).toHaveBeenCalledOnce();
    await show({ scopeKey: 'peer:1' }); expect(signal.aborted).toBe(true);
    await change('password', 'fixture:new-auth');
    await act(async () => finish(authenticated));
    expect(api.onClose).not.toHaveBeenCalled(); expect(alertText()).toBeUndefined();
    expect(field('password').value).toBe('fixture:new-auth');
  });

  it('rejects key material from a picker and ignores a late path after cancel and reopen', async () => {
    const preset: SshSavedConnection = { ...saved, authType: { type: 'PrivateKey', keyPath: '/keys/saved' } };
    api.onPickKeyPath.mockResolvedValueOnce(['-----BEGIN ', 'PRIVATE KEY-----\nfixture:key-bytes'].join(''));
    await show({ saved: preset }); await click('选择私钥路径');
    expect(alertText()).toContain('有效的密钥文件路径'); expect(field('keyPath').value).toBe('/keys/saved');
    expect(document.body.innerHTML).not.toContain('fixture:key-bytes');
    let finish!: (path: string) => void;
    api.onPickKeyPath.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await click('选择私钥路径'); const signal = api.onPickKeyPath.mock.calls[1]![1];
    await click('取消'); expect(signal.aborted).toBe(true);
    await show({ open: false }); await show({ saved: preset }); await act(async () => finish('/keys/late'));
    expect(field('keyPath').value).toBe('/keys/saved'); expect(api.onAuthenticate).not.toHaveBeenCalled();
  });
});
