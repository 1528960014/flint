import { getDesktopHostBridge } from '../hostBridge';
import { daemonRpc, type DaemonRpcClient } from '../rpcClient';
import type { DesktopHostBridge } from '../types/common';
import type {
  DaemonPingResponse,
  MainWindowStateSnapshot,
  SystemInfoSnapshot,
} from '../types/spark';

export function createSystemDomain(rpc: DaemonRpcClient = daemonRpc) {
  return {
    ping(signal?: AbortSignal): Promise<DaemonPingResponse> {
      return rpc.invoke<DaemonPingResponse>('daemon_ping', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    getAppVersion(signal?: AbortSignal): Promise<string> {
      return rpc.invoke<string>('get_app_version', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    getSystemInfo(signal?: AbortSignal): Promise<SystemInfoSnapshot> {
      return rpc.invoke<SystemInfoSnapshot>('get_system_info', undefined, {
        timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    checkPathExists(targetPath: string, signal?: AbortSignal): Promise<boolean> {
      return rpc.invoke<boolean>(
        'check_path_exists',
        { path: targetPath },
        { timeoutTier: 'fast', idempotent: true, signal },
      );
    },
    revealInExplorer(targetPath: string): Promise<void> {
      return rpc.invoke<void>(
        'reveal_in_explorer',
        { path: targetPath },
        { hostLocal: true, timeoutTier: 'fast', idempotent: false },
      );
    },
    getMainWindowState(signal?: AbortSignal): Promise<MainWindowStateSnapshot> {
      return rpc.invoke<MainWindowStateSnapshot>('get_main_window_state', undefined, {
        hostLocal: true, timeoutTier: 'fast',
        idempotent: true,
        signal,
      });
    },
    toggleFullscreen(isFullscreen?: boolean): Promise<MainWindowStateSnapshot> {
      return rpc.invoke<MainWindowStateSnapshot>(
        isFullscreen === undefined ? 'toggle_main_window_fullscreen' : 'set_main_window_fullscreen',
        isFullscreen === undefined ? undefined : { isFullscreen },
        { hostLocal: true, timeoutTier: 'fast', idempotent: false },
      );
    },
    openDevtools(): Promise<boolean> {
      return rpc.invoke<boolean>('debug_open_devtools', undefined, {
        hostLocal: true, timeoutTier: 'fast',
        idempotent: false,
      });
    },
    restartApp(): Promise<void> {
      return rpc.invoke<void>('restart_app', undefined, {
        hostLocal: true, timeoutTier: 'fast',
        idempotent: false,
      });
    },
    quitApp(): Promise<void> {
      return rpc.invoke<void>('quit_app', undefined, {
        hostLocal: true, timeoutTier: 'fast',
        idempotent: false,
      });
    },
    /** Exposes the sandboxed Electron native host bridge safely without leaking global access. */
    getHost(): DesktopHostBridge | null {
      return getDesktopHostBridge();
    },
  };
}

export const systemDomain = createSystemDomain();
