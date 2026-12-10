import { getMainWindowBridge } from '@/daemon-sdk/hostBridge';
import { sshApi } from '@/daemon-sdk/domains/remote-workspaces/ssh';
import type { SshConnectionInput, SshSavedConnection } from './sshStoreTypes';

/** Main-window-only picker for a controller-side *key path*. Never read the file. */
export async function pickCredentialPath(kind: 'privateKey' | 'certificate' | 'fallbackKey', signal: AbortSignal) {
  if (signal.aborted) return null;
  const host = getMainWindowBridge();
  if (!host) throw new Error('当前窗口没有本机密钥路径选择器');
  const path = await host.dialog.open({
    directory: false, multiple: false, title: kind === 'certificate' ? '选择证书文件' : '选择私钥文件',
  });
  return !signal.aborted && typeof path === 'string' ? path : null;
}

export const sshDialogCommands = {
  test: (config: SshConnectionInput, signal: AbortSignal) => sshApi.testConnection(config, signal),
  hosts: (signal: AbortSignal) => sshApi.listConfigHosts(signal),
  wsl: (signal: AbortSignal) => sshApi.listWslDistributions(signal),
  containers: (config: SshConnectionInput, signal: AbortSignal) => sshApi.listDockerContainers(config, signal),
};

export function savedConfig(profile: SshSavedConnection): SshConnectionInput | null {
  if (profile.hasProxyCommand) return null;
  const { authType, lastConnected: _time, hasProxyCommand: _proxy, ...endpoint } = profile;
  if (authType.type === 'Password' || authType.type === 'KeyboardInteractive') return null;
  return { ...endpoint, auth: authType };
}

/** Old daemon's SSH "local" alias is an in-process host filesystem. Its
 * remote Docker exec branch may also describe the parent instead of the container. */
export function targetRestriction(profile: SshSavedConnection): string | null {
  if (profile.hasProxyCommand) return '此配置含宿主管理的 ProxyCommand。为避免丢失或绕过代理，仅允许通过原宿主管理此配置。';
  if (profile.wsl || profile.container?.local) return null;
  if (profile.host.trim().toLowerCase() === 'local' ||
      (profile.authType.type === 'None' && /^(localhost|127\.0\.0\.1)$/i.test(profile.host))) {
    return '这是旧宿主的本机模拟连接，不能将它作为远端文件系统打开。';
  }
  if (profile.container && profile.container.access !== 'sshd') return '当前宿主未证明远端 Docker exec 进入了指定容器。可编辑为容器自己的 SSH 端点。';
  return null;
}
