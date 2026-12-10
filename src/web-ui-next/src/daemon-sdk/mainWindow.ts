import { configDomain } from './domains/config';
import { daemonEventStream } from './eventStream';
import type { DesktopHostBridge } from './types/common';
import type { MainWindowStateSnapshot } from './types/spark';

export const MAIN_WINDOW_CLOSE_REQUESTED = 'openbitfun_main_window_close_requested';
export type CloseAction = 'hide' | 'quit';
export type WindowControl = 'minimize' | 'toggleMaximize' | 'exitFullscreen' | 'close';

// These commands are intercepted by Electron main *before* its daemon dispatcher.
// A stopped/recovering daemon must not disable the local window chrome.
export function readMainWindowState(host: DesktopHostBridge): Promise<MainWindowStateSnapshot> {
  return host.transport.invoke<MainWindowStateSnapshot>('get_main_window_state');
}

export function controlMainWindow(host: DesktopHostBridge, action: WindowControl): Promise<unknown> {
  if (action === 'exitFullscreen') {
    return host.transport.invoke('set_main_window_fullscreen', { isFullscreen: false });
  }
  // close() requests a native close; main prevents it and emits MAIN_WINDOW_CLOSE_REQUESTED.
  return host.window[action]();
}

export async function readCloseBehavior(
  host: DesktopHostBridge,
  signal: AbortSignal,
): Promise<CloseAction | 'ask'> {
  if (host.platform === 'darwin' || daemonEventStream.getConnectionState() !== 'ready') {
    return 'hide';
  }
  try {
    const value = await configDomain.get<unknown>(
      { path: 'app.close_button_behavior', skipRetryOnNotFound: true },
      signal,
    );
    return value === 'ask' || value === 'quit' ? value : 'hide';
  } catch {
    // Missing/unreadable preferences have the same non-destructive default as Electron main.
    return 'hide';
  }
}

export async function finishMainWindowClose(
  host: DesktopHostBridge,
  action: CloseAction,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  if (action === 'quit') {
    await host.transport.invoke('quit_app');
  } else if (host.platform === 'darwin') {
    await host.transport.invoke('hide_main_window_after_close_request');
  } else {
    // minimize_to_tray only calls hide(). Ensure the user can restore the window
    // even if they close it before main's delayed tray initialization.
    await host.transport.invoke('initialize_tray_after_startup');
    if (!signal.aborted) await host.transport.invoke('minimize_to_tray');
  }
}
