import { inspect } from 'node:util';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshConnectionDialog, type SshConnectionDialogProps } from './SshConnectionDialog';
import type { SshConfigHost, SshSavedConnection, SshTestReport } from './SshDialogInputs';

const saved: SshSavedConnection = {
  id: 'profile-a', name: 'Build host', host: 'build.example.test', username: 'builder', port: 2222,
  authType: { type: 'Agent' }, proxyJump: 'relay.example.test', defaultWorkspace: '/workspace',
};
const passed: SshTestReport = { success: true, stages: [{ id: 'transport', label: 'transport', success: true }] };
function fixture() {
  return {
    open: true, scopeKey: 'controller:1', interactiveAuth: true, saved, savedConnections: [saved],
    onClose: vi.fn<() => void>(),
    onSave: vi.fn<SshConnectionDialogProps['onSave']>().mockResolvedValue(undefined),
    onTest: vi.fn<SshConnectionDialogProps['onTest']>().mockResolvedValue(passed),
    onListConfigHosts: vi.fn<SshConnectionDialogProps['onListConfigHosts']>().mockResolvedValue([]),
    onListWslDistributions: vi.fn<SshConnectionDialogProps['onListWslDistributions']>()
      .mockResolvedValue({ supported: true, distributions: [] }),
    onListDockerContainers: vi.fn<SshConnectionDialogProps['onListDockerContainers']>().mockResolvedValue([]),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { resolve, promise };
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
  const el = [...document.querySelectorAll('form button')].find(b => b.textContent === label);
  if (!(el instanceof HTMLButtonElement)) throw new Error('Missing button: ' + label);
  return el;
}
const click = (label: string) => act(async () => button(label).click());
const alertText = () => document.querySelector('[role=alert]')?.textContent;
const report = () => document.querySelector('[data-slot=ssh-probe-report]')?.textContent;

describe('SSH connection editor', () => {
  let host: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let api: ReturnType<typeof fixture>;
  const show = (patch: Partial<SshConnectionDialogProps> = {}) =>
    act(async () => root.render(<SshConnectionDialog {...api} {...patch} />));
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div'); document.body.append(host); root = createRoot(host);
    api = fixture();
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('imports a chosen safe host, keeps key paths and saves only method metadata', async () => {
    const entry = { host: 'build', hostname: 'ci.example.test', user: 'ci', port: 2200,
      proxyJump: 'hop.example.test:2222', identityFile: '/keys/build', certificateFile: '/keys/build-cert.pub' };
    api.onListConfigHosts.mockResolvedValue([entry, { ...entry, host: 'bad-alias', identityFile: ['-----BEGIN ', 'PRIVATE KEY-----'].join('') }]);
    await show({ saved: undefined });
    expect(api.onListConfigHosts).not.toHaveBeenCalled();
    await click('读取 SSH config');
    expect(api.onListConfigHosts).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal));
    expect(field('configHost').textContent).not.toContain('bad-alias');
    expect(field('host').value).toBe('');
    await change('configHost', 'build');
    expect(field('authMethod').value).toBe('PrivateKey');
    expect(field('keyPath').value).toBe(entry.identityFile);
    expect(field('certificatePath').value).toBe(entry.certificateFile);
    const secret = 'fixture:key-unlock';
    await change('passphrase', secret);
    expect(document.body.innerHTML).not.toContain(secret);
    await click('保存配置');
    expect(api.onSave).toHaveBeenCalledOnce();
    const [profile, signal] = api.onSave.mock.calls[0]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(profile).toMatchObject({ id: expect.any(String), host: entry.hostname, username: entry.user, port: entry.port,
      proxyJump: entry.proxyJump });
    expect(profile.auth).toEqual({ type: 'PrivateKey', keyPath: entry.identityFile, certificatePath: entry.certificateFile });
    expect(JSON.stringify(profile)).not.toContain(secret);
    expect(field('passphrase').value).toBe('');
    expect(api.onTest).not.toHaveBeenCalled();
    expect(api.onClose).toHaveBeenCalledOnce();
  });

  it('keeps a late SSH config listing from replacing hosts on a new scope', async () => {
    const old = deferred<SshConfigHost[]>();
    api.onListConfigHosts.mockReturnValueOnce(old.promise).mockResolvedValueOnce([{ host: 'peer-build' }]);
    await show(); await click('读取 SSH config');
    const signal = api.onListConfigHosts.mock.calls[0]![0];
    await show({ scopeKey: 'peer:1' }); expect(signal.aborted).toBe(true);
    await click('读取 SSH config'); await change('configHost', 'peer-build');
    await act(async () => old.resolve([{ host: 'obsolete-host' }]));
    expect(field('host').value).toBe('peer-build'); expect(field('configHost').value).toBe('peer-build');
    expect(document.body.innerHTML).not.toContain('obsolete-host');
    expect(api.onSave).not.toHaveBeenCalled(); expect(api.onTest).not.toHaveBeenCalled();
  });

  it.each(['Password', 'KeyboardInteractive'] as const)('uses %s credentials only for the probe, not the save', async method => {
    const password = ' fixture:password ', otp = 'fixture:otp';
    await show(); await change('authMethod', method); await change('password', password);
    if (method === 'KeyboardInteractive') await change('otp', otp);
    await click('测试连接');
    const request = api.onTest.mock.calls[0]![0];
    expect(request.auth).toEqual(method === 'Password' ? { type: method, password } : { type: method, responses: [password, otp] });
    expect(field('password').value).toBe('');
    if (method === 'KeyboardInteractive') expect(field('otp').value).toBe('');
    expect(report()).toContain('连接测试通过');
    expect(api.onClose).not.toHaveBeenCalled(); expect(api.onSave).not.toHaveBeenCalled();
    await change('password', password);
    if (method === 'KeyboardInteractive') await change('otp', otp);
    expect(report()).toBeUndefined();
    await click('保存配置');
    const profile = api.onSave.mock.calls[0]![0];
    expect(profile.id).toBe(saved.id);
    expect(profile.auth).toEqual({ type: method });
    expect(JSON.stringify(profile)).not.toContain(password.trim());
    expect(JSON.stringify(profile)).not.toContain(otp);
  });

  it('invalidates a previous probe when the host picker replaces a tested key path', async () => {
    const onPickKeyPath = vi.fn<NonNullable<SshConnectionDialogProps['onPickKeyPath']>>().mockResolvedValue('/keys/new');
    await show({ onPickKeyPath, saved: { ...saved, authType: { type: 'PrivateKey', keyPath: '/keys/old' } } });
    await click('测试连接');
    expect(report()).toContain('连接测试通过');
    const pick = document.querySelector<HTMLButtonElement>('button[aria-label="选择私钥路径"]')!;
    await act(async () => pick.click());
    expect(field('keyPath').value).toBe('/keys/new');
    expect(report()).toBeUndefined();
    expect(api.onTest).toHaveBeenCalledTimes(1);
  });

  it('does not treat partial, empty, negative or rejected probes as success or render host diagnostics', async () => {
    const diagnostic = 'fixture:host-diagnostic';
    const writes = vi.spyOn(Storage.prototype, 'setItem');
    const logs = (['info', 'log', 'warn', 'error', 'debug', 'trace'] as const).map(key => vi.spyOn(console, key));
    const stage = { id: diagnostic, label: diagnostic, success: false, error: diagnostic };
    await show();
    for (const result of [
      { success: true, stages: [stage], serverInfo: { hostname: diagnostic, osType: diagnostic, homeDir: diagnostic } },
      { success: true, stages: [] }, { success: false, stages: [{ ...stage, success: true }] },
    ]) {
      api.onTest.mockResolvedValueOnce(result);
      await click('测试连接');
      expect(report()).toContain('连接测试未通过');
      expect(document.body.innerHTML).not.toContain(diagnostic);
    }
    await change('authMethod', 'Password'); await change('password', diagnostic);
    expect(document.body.innerHTML).not.toContain(diagnostic);
    api.onTest.mockRejectedValueOnce(new Error(diagnostic));
    await click('测试连接');
    expect(alertText()).toContain('连接测试未完成'); expect(report()).toBeUndefined();
    await change('password', diagnostic);
    api.onSave.mockRejectedValueOnce(new Error(diagnostic)); await click('保存配置');
    expect(alertText()).toContain('未确认配置已保存'); expect(document.body.innerHTML).not.toContain(diagnostic);
    expect(api.onSave.mock.calls[0]![0].auth).toEqual({ type: 'Password' });
    expect(JSON.stringify(writes.mock.calls)).not.toContain(diagnostic);
    for (const storage of [localStorage, sessionStorage]) expect(JSON.stringify(storage)).not.toContain(diagnostic);
    for (const log of logs) expect(inspect(log.mock.calls, { depth: null })).not.toContain(diagnostic);
    expect(api.onClose).not.toHaveBeenCalled();
  });

  it('validates the endpoint and focuses its error; a managed ProxyCommand cannot be saved or tested', async () => {
    await show(); await change('port', '65536'); await click('保存配置');
    expect(field('port').getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(field('port').getAttribute('aria-describedby')!)?.textContent).toContain('65535');
    expect(document.activeElement).toBe(field('port'));
    await show({ saved: { ...saved, id: 'managed', hasProxyCommand: true } });
    expect(button('保存配置').disabled).toBe(true); expect(button('测试连接').disabled).toBe(true);
    await click('保存配置'); await click('测试连接');
    expect(api.onSave).not.toHaveBeenCalled(); expect(api.onTest).not.toHaveBeenCalled();
  });

  it('aborts old probe and save deliveries across scope changes even with the same profile id', async () => {
    const probe = deferred<SshTestReport>(); api.onTest.mockReturnValueOnce(probe.promise);
    await show(); await click('测试连接');
    const probeSignal = api.onTest.mock.calls[0]![1];
    await show({ scopeKey: 'peer:1' });
    expect(probeSignal.aborted).toBe(true);
    await act(async () => probe.resolve(passed)); expect(report()).toBeUndefined();
    const save = deferred<void>(); api.onSave.mockReturnValueOnce(save.promise);
    await click('保存配置');
    expect(button('取消').disabled).toBe(true); expect(button('保存配置').disabled).toBe(true);
    await click('取消'); await click('保存配置');
    expect(api.onSave).toHaveBeenCalledOnce();
    const saveSignal = api.onSave.mock.calls[0]![1];
    await show({ scopeKey: 'peer:2' }); expect(saveSignal.aborted).toBe(true);
    await act(async () => save.resolve());
    expect(api.onClose).not.toHaveBeenCalled(); expect(button('保存配置').disabled).toBe(false);
  });

  it('requires an installed WSL distribution for testing, without probing SSH or substituting another distro', async () => {
    const wsl = { ...saved, wsl: { distribution: 'SavedDistro', user: 'dev' } };
    await show({ saved: wsl }); expect(field('target').value).toBe('wsl');
    api.onListWslDistributions.mockResolvedValueOnce({ supported: false, distributions: [] });
    await click('读取 WSL 发行版'); expect(document.body.textContent).toContain('当前宿主不支持 WSL');
    await click('测试连接'); expect(alertText()).toContain('已安装');
    api.onListWslDistributions.mockResolvedValueOnce({ supported: true, distributions: ['TestDistro'] });
    await click('读取 WSL 发行版');
    expect(field('distribution').value).toBe('SavedDistro');
    await click('测试连接'); expect(api.onTest).not.toHaveBeenCalled();
    await change('distribution', 'TestDistro'); await click('测试连接');
    expect(api.onTest.mock.calls[0]![0]).toMatchObject({ id: saved.id, wsl: { distribution: 'TestDistro', user: 'dev' } });
    expect(document.querySelector('[name=authMethod]')).toBeNull();
    expect(api.onListDockerContainers).not.toHaveBeenCalled();
  });

  it('discovers remote containers only on the selected SSH parent and never reuses that transport for local Docker', async () => {
    const parent: SshSavedConnection = { ...saved, authType: { type: 'Password' } };
    api.onListDockerContainers.mockResolvedValue([{ id: 'abc', name: 'build-box' }, { id: 'bad', name: '--flag' }]);
    await show({ saved: undefined, savedConnections: [parent] }); await change('target', 'remoteDocker');
    expect(button('读取容器列表').disabled).toBe(true);
    await click('测试连接'); expect(alertText()).toContain('已保存 SSH 主机');
    expect(api.onTest).not.toHaveBeenCalled();
    await change('parentId', parent.id); await change('password', 'fixture:discovery'); await click('读取容器列表');
    const [request, signal] = api.onListDockerContainers.mock.calls[0]!;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(request).toMatchObject({ host: parent.host, port: parent.port, username: parent.username, proxyJump: parent.proxyJump,
      container: { local: false }, auth: { type: 'Password', password: 'fixture:discovery' } });
    expect(request.id).not.toBe(parent.id);
    expect(field('password').value).toBe('');
    expect(field('containerChoice').textContent).not.toContain('--flag');
    await change('containerChoice', 'build-box'); await change('access', 'docker-exec');
    await click('保存配置');
    expect(api.onSave.mock.calls[0]![0]).toMatchObject({ id: request.id, host: parent.host,
      container: { local: false, access: 'docker-exec', name: 'build-box' } });
    expect(api.onSave.mock.calls[0]![0].auth).toEqual({ type: 'Password' });

    await show({ open: false }); await show({ saved: undefined }); await change('target', 'localDocker');
    expect(document.querySelector('[name=parentId], [name=authMethod]')).toBeNull();
    await change('containerName', 'local-box'); await click('测试连接');
    const local = api.onTest.mock.calls[0]![0];
    expect(local).toMatchObject({ container: { name: 'local-box', local: true } });
    expect(local.host).not.toBe(parent.host); expect(local.proxyJump).toBeUndefined();
  });

  it('uses the container’s own SSH endpoint for sshd instead of Docker discovery', async () => {
    await show({ saved: undefined }); await change('target', 'containerSshd');
    await change('host', 'box.example.test'); await change('username', 'dev'); await change('port', '2201');
    await click('测试连接');
    expect(api.onTest.mock.calls[0]![0]).toMatchObject({ host: 'box.example.test', username: 'dev', port: 2201,
      auth: { type: 'Agent' }, container: { access: 'sshd', local: false } });
    expect(api.onListDockerContainers).not.toHaveBeenCalled();
  });
});
