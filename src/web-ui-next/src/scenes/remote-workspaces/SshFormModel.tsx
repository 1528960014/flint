import type {
  SshConfigHost, SshConnectionInput, SshProfileAuth, SshProfileInput, SshRequestAuth,
  SshSavedConnection, SshTarget, SshTestReport, SshWslDistributions,
} from './SshDialogInputs';

/** Only these locally-authored validation messages may reach the UI. */
export class SshFieldIssue extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

export function control(form: HTMLFormElement | null, name: string) {
  const el = form?.elements.namedItem(name);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement ? el : null;
}
function value(form: HTMLFormElement, name: string) { return control(form, name)?.value ?? ''; }
function text(form: HTMLFormElement, name: string) { return value(form, name).trim(); }
export function clearCredentials(form: HTMLFormElement | null) {
  form?.querySelectorAll<HTMLInputElement>('input[type=password]').forEach(el => { el.value = ''; });
}

export function targetOf(profile?: SshSavedConnection): SshTarget {
  if (profile?.wsl) return 'wsl';
  if (!profile?.container) return 'ssh';
  if (profile.container.access === 'sshd') return 'containerSshd';
  return profile.container.local ? 'localDocker' : 'remoteDocker';
}

// Accept aliases (including Unicode) and IPv6, not a URI, userinfo, an SSH
// option, or a shell fragment. "local" is a special LOCAL transport in Rust.
const hostToken = /^(?!-)(?:[\p{L}\p{N}_.-]+|\[?[\da-f:]+(?:%[\w.-]+)?\]?)$/iu;
const userToken = /^(?!-)[\p{L}\p{N}_.$\\-]+$/u;
const jumpToken = /^(?:(?!-)[\p{L}\p{N}_.$\\-]+@)?(?:[\da-f:]+|\[[\da-f:]+(?:%[\w.-]+)?\]|(?!-)[\p{L}\p{N}_.-]+)(?::(\d+))?$/iu;
function validPort(n: number) { return Number.isInteger(n) && n >= 1 && n <= 65535; }
function validJumps(chain: string) {
  return chain.split(',').every(hop => {
    const m = hop.trim().match(jumpToken);
    return !!m && (!m[1] || validPort(Number(m[1])));
  });
}
function validateEndpoint(host: string, username: string, port: number, auth: SshProfileAuth, jump?: string) {
  if (!hostToken.test(host) || host.toLowerCase() === 'local' ||
      (auth.type === 'None' && /^(localhost|127\.0\.0\.1)$/i.test(host))) {
    throw new SshFieldIssue('host', '请输入 SSH 主机名或地址，不要使用带凭据的 URL 或宿主的本机传输别名。');
  }
  if (!userToken.test(username)) throw new SshFieldIssue('username', '请输入 SSH 用户名，不要包含主机或密码。');
  if (!validPort(port)) throw new SshFieldIssue('port', 'SSH 端口必须是 1 至 65535 的整数。');
  if (jump && !validJumps(jump)) throw new SshFieldIssue('proxyJump', '跳板格式为 [用户@]主机[:端口]，多跳用逗号分隔。');
}

/** No raw key bytes, multiline credentials or credential-bearing URIs in path fields. */
export function safePath(path: string) {
  return !/[\r\n\0]|-----BEGIN [^-]*KEY-----|:\/\/[^/\s]*@/i.test(path);
}
function pathValue(form: HTMLFormElement, name: string) {
  const path = text(form, name);
  if (!safePath(path)) throw new SshFieldIssue(name, '此处只接受文件路径，请勿粘贴密钥内容。');
  return path;
}

export function importableHost(h: SshConfigHost) {
  return hostToken.test(h.host) && hostToken.test(h.hostname || h.host)
    && (h.hostname || h.host).toLowerCase() !== 'local'
    && (!h.user || userToken.test(h.user)) && (h.port == null || validPort(h.port))
    && (!h.proxyJump || validJumps(h.proxyJump))
    && safePath(h.identityFile ?? '') && safePath(h.certificateFile ?? '');
}
export function importedAuth(h?: SshConfigHost): SshProfileAuth {
  if (!h) return { type: 'Agent' };
  if (h.identityFile) return { type: 'PrivateKey', keyPath: h.identityFile, certificatePath: h.certificateFile };
  return h.agent ? { type: 'Agent' } : { type: 'Password' };
}

export function readProfileAuth(form: HTMLFormElement, allowNone: boolean): SshProfileInput['auth'] {
  switch (text(form, 'authMethod')) {
    case 'Password': return { type: 'Password' };
    case 'KeyboardInteractive': return { type: 'KeyboardInteractive' };
    case 'PrivateKey': {
      const keyPath = pathValue(form, 'keyPath');
      if (!keyPath) throw new SshFieldIssue('keyPath', '请输入私钥文件路径。');
      return { type: 'PrivateKey', keyPath, certificatePath: pathValue(form, 'certificatePath') || undefined };
    }
    case 'Agent': return { type: 'Agent', keyFingerprint: text(form, 'keyFingerprint') || undefined,
      fallbackKeyPath: pathValue(form, 'fallbackKeyPath') || undefined };
    case 'None': if (allowNone) return { type: 'None' };
  }
  throw new SshFieldIssue('authMethod', '当前宿主不支持此认证方式。');
}

/** Read secrets only at the last possible point, for a non-persisting callback. */
export function oneTimeAuth(form: HTMLFormElement, auth: SshProfileInput['auth'], interactiveAuth?: boolean): SshRequestAuth {
  if (auth.type === 'Password' || auth.type === 'KeyboardInteractive' || (auth.type === 'PrivateKey' && value(form, 'passphrase'))) {
    if (!interactiveAuth) throw new SshFieldIssue('authMethod', '此宿主尚未确认交互认证能力，可改用已解锁的密钥或 SSH Agent。');
  }
  if (auth.type === 'PrivateKey') return { ...auth, passphrase: value(form, 'passphrase') || undefined };
  if (auth.type === 'Password') {
    const password = value(form, 'password');
    if (!password) throw new SshFieldIssue('password', '请输入本次认证的密码。');
    return { type: 'Password', password };
  }
  if (auth.type === 'KeyboardInteractive') {
    const responses = [value(form, 'password'), value(form, 'otp')].filter(s => s !== '');
    if (!responses.length) throw new SshFieldIssue('password', '请输入挑战密码或一次性验证码。');
    return { type: 'KeyboardInteractive', responses };
  }
  return auth;
}

export interface SshEditorContext {
  id: string;
  target: SshTarget;
  saved?: SshSavedConnection;
  parent?: SshSavedConnection;
  wsl?: SshWslDistributions;
  allowNone: boolean;
}

/** One schema for both the visible limits and the final request validation. */
export const sshOptionFields = [
  { name: 'connectTimeoutSecs', label: '连接超时（秒）', fallback: 30, max: undefined },
  { name: 'authTimeoutSecs', label: '认证超时（秒）', fallback: 60, max: undefined },
  { name: 'authAttempts', label: '认证尝试次数', fallback: 3, max: 10 },
  { name: 'connectAttempts', label: '连接尝试次数', fallback: 1, max: 5 },
] as const;

function readOptions(form: HTMLFormElement, fallback?: SshProfileInput['options']) {
  if (!control(form, 'connectAttempts')) return fallback;
  const options = { connectTimeoutSecs: 30, authTimeoutSecs: 60, authAttempts: 3, connectAttempts: 1 };
  for (const { name, label, max } of sshOptionFields) {
    const raw = text(form, name);
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < 1 || (max && n > max)) {
      throw new SshFieldIssue(name, label + (max ? '必须是 1 至 ' + max + ' 的整数。' : '必须是正整数。'));
    }
    options[name] = n;
  }
  return options;
}

export const validContainerName = (name: string) => /^[a-z\d][a-z\d_.-]*$/i.test(name);

export function readProfile(form: HTMLFormElement, ctx: SshEditorContext, intent: 'save' | 'test' | 'discover'): SshProfileInput {
  const { id, saved, target, parent } = ctx;
  if (saved?.hasProxyCommand || parent?.hasProxyCommand) {
    throw new SshFieldIssue('', '含宿主管理的 ProxyCommand 的配置不能在此修改或测试。');
  }
  const name = text(form, 'name');
  const defaultWorkspace = text(form, 'defaultWorkspace') || undefined;
  if (target === 'wsl') {
    const distribution = text(form, 'distribution');
    const user = text(form, 'wslUser') || undefined;
    if (user && !userToken.test(user)) throw new SshFieldIssue('wslUser', '请输入有效的 WSL 用户名。');
    const installed = ctx.wsl?.supported && ctx.wsl.distributions.includes(distribution);
    if (!distribution || (!installed && !(intent === 'save' && distribution === saved?.wsl?.distribution))) {
      throw new SshFieldIssue('distribution', '请先读取宿主的 WSL 列表并选择已安装的发行版。');
    }
    return { id, name: name || `WSL · ${distribution}`, host: 'wsl.invalid', port: 0, username: user ?? '',
      auth: { type: 'PrivateKey', keyPath: '' }, wsl: { distribution, user }, defaultWorkspace, options: saved?.options };
  }
  const local = target === 'localDocker';
  const inherited = target === 'remoteDocker';
  if (inherited && (!parent || parent.wsl || (parent.container && parent !== saved))) {
    throw new SshFieldIssue('parentId', '请选择运行 Docker 的已保存 SSH 主机。');
  }
  const host = local ? 'local-docker' : inherited ? parent!.host : text(form, 'host');
  const username = local ? 'docker' : inherited ? parent!.username : text(form, 'username');
  const portText = text(form, 'port');
  const port = local ? 22 : inherited ? parent!.port : /^\d+$/.test(portText) ? Number(portText) : NaN;
  const auth = local ? { type: 'PrivateKey', keyPath: '' } as const : readProfileAuth(form, ctx.allowNone);
  const proxyJump = local ? undefined : inherited ? parent!.proxyJump : text(form, 'proxyJump') || undefined;
  if (!local) validateEndpoint(host, username, port, auth, proxyJump);
  const containerName = text(form, 'containerName') || (target === 'containerSshd' ? saved?.container?.name || host
    : intent === 'discover' ? 'discovery' : '');
  if (target !== 'ssh' && !containerName) throw new SshFieldIssue('containerName', '请输入容器名称或 ID。');
  if ((target === 'localDocker' || inherited) && !validContainerName(containerName)) {
    throw new SshFieldIssue('containerName', '请输入有效的容器名称或 ID，不要包含参数或路径。');
  }
  const access = target === 'containerSshd' ? 'sshd' : text(form, 'access') === 'auto' ? 'auto' : 'docker-exec';
  const container = target === 'ssh' ? undefined : { name: containerName, access, local,
    dockerPath: text(form, 'dockerPath') || saved?.container?.dockerPath || 'docker',
    shell: text(form, 'shell') || saved?.container?.shell || '/bin/sh',
    user: target === 'containerSshd' ? saved?.container?.user : text(form, 'containerUser') || undefined,
    interactive: control(form, 'interactive') ? text(form, 'interactive') !== 'no'
      : saved?.container?.interactive ?? true } satisfies SshConnectionInput['container'];
  const endpoint = inherited ? parent : saved;
  return { id, name: name || container?.name || `${username}@${host}`, host, port, username, auth,
    defaultWorkspace, proxyJump, options: readOptions(form, endpoint?.options), container };
}

export function reconnectConfig(form: HTMLFormElement, saved: SshSavedConnection, interactiveAuth?: boolean): SshConnectionInput {
  if (!saved.id.trim() || saved.wsl || saved.container?.local || saved.hasProxyCommand || saved.authType.type === 'None') {
    throw new SshFieldIssue('', '该配置没有可重新认证的 SSH 端点。');
  }
  const username = control(form, 'username') ? text(form, 'username') : saved.username;
  const auth = oneTimeAuth(form, readProfileAuth(form, false), interactiveAuth);
  validateEndpoint(saved.host, username, saved.port, auth, saved.proxyJump);
  return { id: saved.id, name: saved.name, host: saved.host, port: saved.port, username, auth,
    proxyJump: saved.proxyJump, container: saved.container,
    options: saved.options, defaultWorkspace: saved.defaultWorkspace };
}

// Never retain/display host diagnostics or labels: even stderr, stage labels and
// serverInfo may quote the original request or contain environment secrets.
export function summarizeProbe(report: SshTestReport) {
  const labels: Record<string, string> = { config: '配置', target: '目标主机', transport: '传输',
    container: '容器', 'docker-host': 'Docker 宿主', wsl: 'WSL' };
  const stages = report.stages.map((stage, i) => ({
    title: /^jump-\d+$/.test(stage.id) ? '跳板 ' + stage.id.slice(5)
      : Object.hasOwn(labels, stage.id) ? labels[stage.id]! : '阶段 ' + (i + 1),
    passed: stage.success === true,
  }));
  return { passed: report.success === true && stages.length > 0 && stages.every(s => s.passed), stages };
}
