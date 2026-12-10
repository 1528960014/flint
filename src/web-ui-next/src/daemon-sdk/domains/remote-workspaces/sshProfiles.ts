import type {
  SshConfigHost, SshConnectionInput, SshContainerAccess, SshDockerContainer, SshEndpoint, SshProfileAuth,
  SshProfileInput, SshRequestAuth, SshSavedConnection, SshTestReport,
} from './sshTypes';
import { array, bool, check, id, optional, port, record, string, uint } from './sshWire';

function access(raw: unknown): SshContainerAccess {
  check(raw === 'sshd' || raw === 'docker-exec' || raw === 'auto'); return raw;
}
function options(raw: unknown): NonNullable<SshEndpoint['options']> {
  const row = record(raw);
  return { connectTimeoutSecs: uint(row.connectTimeoutSecs), authTimeoutSecs: uint(row.authTimeoutSecs),
    authAttempts: uint(row.authAttempts, 0xffffffff), connectAttempts: uint(row.connectAttempts, 0xffffffff) };
}
function container(raw: unknown): NonNullable<SshEndpoint['container']> {
  const row = record(raw);
  return { name: id(row.name), access: access(row.access), local: bool(row.local),
    dockerPath: string(row.dockerPath), shell: string(row.shell), user: optional(row.user, string),
    interactive: bool(row.interactive) };
}
function wsl(raw: unknown): NonNullable<SshEndpoint['wsl']> {
  const row = record(raw);
  return { distribution: id(row.distribution), user: optional(row.user, string) };
}
const hostToken = /^(?!-)(?:[\p{L}\p{N}_.-]+|\[?[\da-f:]+(?:%[\w.-]+)?\]?)$/iu;
const userToken = /^(?!-)[\p{L}\p{N}_.$\\-]+$/u;
function jumpChain(raw: unknown) {
  const chain = string(raw);
  for (const hop of chain.split(',')) {
    const match = /^(?:([^@]+)@)?(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hop);
    check(match && (!match[1] || userToken.test(match[1])) && hostToken.test(match[2]!));
    if (match[3]) port(Number(match[3]));
  }
  return chain;
}
function endpoint(row: Record<string, unknown>): SshEndpoint {
  const result = { id: id(row.id), name: string(row.name), host: string(row.host),
    username: string(row.username), port: uint(row.port, 65535), defaultWorkspace: optional(row.defaultWorkspace, string),
    proxyJump: optional(row.proxyJump, jumpChain), container: optional(row.container, container),
    wsl: optional(row.wsl, wsl), options: optional(row.options, options) };
  // Old explicit Docker/WSL profiles may have no SSH endpoint and port 0.
  check(!result.host || hostToken.test(result.host));
  check(!result.username || userToken.test(result.username));
  return result;
}
function profileAuth(raw: unknown): SshProfileAuth {
  const row = record(raw);
  switch (row.type) {
    case 'Password': case 'KeyboardInteractive': case 'None': return { type: row.type };
    case 'PrivateKey': return { type: 'PrivateKey', keyPath: string(row.keyPath),
      certificatePath: optional(row.certificatePath, string) };
    case 'Agent': return { type: 'Agent', keyFingerprint: optional(row.keyFingerprint, string),
      fallbackKeyPath: optional(row.fallbackKeyPath, string) };
    default: throw new Error('不支持的 SSH 认证方式。');
  }
}
function secret(raw: unknown) { check(typeof raw === 'string'); return raw; }
function requestAuth(raw: unknown): SshRequestAuth {
  const auth = profileAuth(raw);
  const row = record(raw);
  switch (auth.type) {
    case 'Password': return { ...auth, password: secret(row.password) };
    case 'KeyboardInteractive': return { ...auth, responses: array(row.responses).map(secret) };
    case 'PrivateKey': return { ...auth, passphrase: optional(row.passphrase, secret) };
    default: return auth;
  }
}

export function savedConnection(raw: unknown): SshSavedConnection {
  const row = record(raw);
  return { ...endpoint(row), authType: profileAuth(row.authType), lastConnected: optional(row.lastConnected, uint),
    ...(row.proxyCommand ? { hasProxyCommand: true } : {}) };
}

/** Explicit allowlists even for nested objects: structural TS types do not remove extra runtime fields. */
export function profileConfig(input: SshProfileInput): SshProfileInput {
  const row = record(input);
  check(!row.proxyCommand && !row.hasProxyCommand);
  const config = { ...endpoint(row), auth: profileAuth(row.auth) };
  check(!(config.container && config.wsl));
  if (!config.container?.local && !config.wsl) {
    check(config.host !== '' && config.port > 0);
    if (config.auth.type === 'PrivateKey') check(config.auth.keyPath.trim() !== '');
  }
  return config;
}
export function connectionConfig(input: SshConnectionInput, action: 'connect' | 'test' | 'discover'): SshConnectionInput {
  const config = profileConfig(input);
  const container = config.container;
  const localAlias = config.host.toLowerCase() === 'local' ||
    (config.auth.type === 'None' && /^(localhost|127\.0\.0\.1)$/i.test(config.host));
  if (action === 'discover') {
    // The daemon silently runs local docker ps on a missing/malformed config or empty/local host.
    check(!config.wsl && (container?.local || !localAlias));
  } else {
    // Standalone remote docker-exec probes the parent, not the selected container.
    check(!container || (container.local ? container.access !== 'sshd' : container.access === 'sshd'));
    // ssh_test_connection checks "local" *before* the Docker/WSL branch.
    check(!localAlias || (action === 'connect' && (container?.local || config.wsl)));
  }
  if (container?.local) check(!container.name.startsWith('-'));
  return { ...config, auth: requestAuth(input.auth) };
}

export function configHost(raw: unknown): SshConfigHost {
  const row = record(raw);
  const host = id(row.host);
  const hostname = optional(row.hostname, id);
  const user = optional(row.user, id);
  check(hostToken.test(host) && (!hostname || hostToken.test(hostname)) && (!user || userToken.test(user)));
  return { host, hostname, user, port: optional(row.port, port), identityFile: optional(row.identityFile, string),
    certificateFile: optional(row.certificateFile, string), agent: optional(row.agent, bool),
    proxyJump: optional(row.proxyJump, jumpChain) };
}
export function dockerContainer(raw: unknown): SshDockerContainer {
  const row = record(raw);
  return { id: id(row.id), name: id(row.name), image: string(row.image), status: string(row.status), state: string(row.state) };
}
export function testReport(raw: unknown): SshTestReport {
  const row = record(raw);
  const success = bool(row.success);
  const labels = new Map(Object.entries({ config: '配置', transport: '传输', target: '目标主机',
    container: '容器', 'docker-host': 'Docker 宿主', wsl: 'WSL' }));
  const stages = array(row.stages).map((item, index) => {
    const stage = record(item);
    check(typeof stage.id === 'string');
    const key = labels.has(stage.id) || /^jump-\d{1,4}$/.test(stage.id) ? stage.id : 'stage-' + (index + 1);
    const passed = bool(stage.success);
    return { id: key, label: labels.get(key) ?? '阶段 ' + (index + 1), success: passed,
      ...(!passed ? { error: '宿主未通过此项检查。' } : {}) };
  });
  check(!success || (stages.length > 0 && stages.every(s => s.success)));
  return { success, stages, resolvedContainerAccess: optional(row.resolvedContainerAccess, access) };
}
