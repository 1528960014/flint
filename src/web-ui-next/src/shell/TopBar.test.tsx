import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { daemonEventStream } from '@/daemon-sdk/eventStream';
import { setDesktopHostBridgeOverrideForTests } from '@/daemon-sdk/hostBridge';
import type { DesktopHostBridge } from '@/daemon-sdk/types/common';
import * as drafts from '@/domains/draftGuard';
import { useAppShellStore } from '@/domains/stores/appShellStore';
import { TooltipProvider } from '@/ui';
import { TopBar } from './TopBar';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const closeRequested = 'openbitfun_main_window_close_requested';
const noDrag = '[class~="[-webkit-app-region:no-drag]"]';

function installHost(platform: string, { label = 'main', native = true, behavior = 'ask' } = {}) {
  const events = new EventTarget();
  function listen<T>(name: string, callback: (value: T) => void) {
    const listener = (event: Event) => callback((event as CustomEvent<T>).detail);
    events.addEventListener(name, listener);
    return () => events.removeEventListener(name, listener);
  }

  const state = { isFocused: false, isMaximized: false, isFullscreen: false, isMinimized: false, isVisible: true };
  const invoke = vi.fn(async (cmd: string) => {
    switch (cmd) {
      case 'get_main_window_state': return { ...state };
      case 'get_config': return behavior;
      case 'set_main_window_fullscreen':
      case 'initialize_tray_after_startup':
      case 'minimize_to_tray':
      case 'hide_main_window_after_close_request':
      case 'quit_app': return null;
      default: throw new Error(`Unexpected command: ${cmd}`);
    }
  });
  const controls = {
    label,
    supportsNativeControls: native,
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onResized: (cb: () => void) => listen('resize', cb),
    onFocusChanged: (cb: (focused: boolean) => void) => listen('focus', cb),
  } satisfies Partial<DesktopHostBridge['window']>;
  setDesktopHostBridgeOverrideForTests({
    host: 'electron', protocolVersion: 1, platform,
    transport: { invoke, listen }, window: controls, log: { warn: vi.fn() },
  } as unknown as DesktopHostBridge);
  return {
    controls, invoke, state,
    send: (name: string, detail?: unknown) => events.dispatchEvent(new CustomEvent(name, { detail })),
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setDesktopHostBridgeOverrideForTests(null);
  useAppShellStore.getState().reset();
  daemonEventStream.setConnectionState('ready');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  setDesktopHostBridgeOverrideForTests(undefined);
  daemonEventStream.setConnectionState('ready');
  vi.restoreAllMocks();
});
const renderBar = () => act(async () => root.render(
  <TooltipProvider><TopBar rightSlot={<button>slot action</button>} /></TooltipProvider>,
));
const button = (label: string) => {
  const element = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(element, label).not.toBeNull();
  return element!;
};

it.each(['win32', 'linux'])('wires %s controls and tracks native resize/focus even without a daemon', async platform => {
  const host = installHost(platform);
  daemonEventStream.setConnectionState('recovering');
  await renderBar();
  const header = container.querySelector('header')!;
  expect(header.classList.contains('[-webkit-app-region:drag]')).toBe(true);
  for (const action of header.querySelectorAll('button')) expect(action.closest(noDrag)).not.toBeNull();
  expect(header.querySelector('[data-topbar-scene]')!.closest(noDrag)).toBeNull();
  expect(useAppShellStore.getState()).toMatchObject({ platform, windowFocused: false });

  await act(async () => {
    button('最小化窗口').click();
    button('最大化窗口').click();
  });
  expect(host.controls.minimize).toHaveBeenCalledOnce();
  expect(host.controls.toggleMaximize).toHaveBeenCalledOnce();

  host.state.isMaximized = true;
  host.state.isFocused = true;
  await act(async () => { host.send('resize'); });
  await act(async () => { button('还原窗口').click(); });
  expect(host.controls.toggleMaximize).toHaveBeenCalledTimes(2);
  host.state.isFullscreen = true;
  await act(async () => { host.send('resize'); host.send('focus', false); });
  expect(useAppShellStore.getState().windowFocused).toBe(false);
  await act(async () => { button('退出全屏').click(); });
  expect(host.invoke).toHaveBeenCalledWith('set_main_window_fullscreen', { isFullscreen: false });

  await act(async () => { button('关闭窗口').click(); });
  expect(host.controls.close).toHaveBeenCalledOnce();
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).not.toContain('minimize_to_tray');
  host.invoke.mockClear();
  await act(async () => { host.send(closeRequested); });
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['initialize_tray_after_startup', 'minimize_to_tray']);
  expect(host.controls.close).toHaveBeenCalledOnce();

  await act(async () => root.render(null));
  host.invoke.mockClear();
  await act(async () => { host.send('resize'); host.send('focus', true); host.send(closeRequested); });
  expect(host.invoke).not.toHaveBeenCalled();
  expect(useAppShellStore.getState().windowFocused).toBe(false);
});

it.each([
  ['取消', []],
  ['最小化到托盘', ['initialize_tray_after_startup', 'minimize_to_tray']],
  ['退出应用', ['quit_app']],
] as const)('presents ask on native close; %s runs only the chosen action', async (label, commands) => {
  const host = installHost('win32');
  await renderBar();
  host.invoke.mockClear();
  // Alt+F4 has no preceding renderer click. Repeated requests must share one prompt.
  await act(async () => { host.send(closeRequested); host.send(closeRequested); });
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['get_config']);
  expect(host.invoke).toHaveBeenCalledWith('get_config', {
    request: { path: 'app.close_button_behavior', skipRetryOnNotFound: true },
  });
  const dialogs = document.querySelectorAll('[role="dialog"]');
  expect(dialogs).toHaveLength(1);
  const choice = [...dialogs[0]!.querySelectorAll('button')].find(b => b.textContent === label);
  expect(choice).toBeDefined();
  await act(async () => choice!.click());
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['get_config', ...commands]);
  expect(host.controls.close).not.toHaveBeenCalled();
});

it('does not finish a configured quit if the draft guard vetoes it', async () => {
  const host = installHost('linux', { behavior: 'quit' });
  const guard = vi.spyOn(drafts, 'requestDraftGuard').mockResolvedValueOnce(false);
  await renderBar();
  host.invoke.mockClear();
  await act(async () => { host.send(closeRequested); });
  expect(guard).toHaveBeenCalledOnce();
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['get_config']);
  await act(async () => { host.send(closeRequested); });
  expect(host.invoke).toHaveBeenCalledWith('quit_app');
});

it('leaves room for native macOS lights and handles their close request without reading preferences', async () => {
  const host = installHost('darwin');
  await renderBar();
  const header = container.querySelector('header')!;
  expect(header.classList.contains('pl-20')).toBe(true);
  expect(container.querySelector('[aria-label="窗口控件"]')).toBeNull();
  host.state.isFullscreen = true;
  await act(async () => { host.send('resize'); });
  expect(header.classList.contains('pl-20')).toBe(false);
  host.invoke.mockClear();
  await act(async () => { host.send(closeRequested); });
  expect(host.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(['hide_main_window_after_close_request']);
});

it.each(['browser', 'desktop-card', 'unsupported'])('omits native chrome and listeners for %s', async kind => {
  const host = kind === 'browser' ? null : installHost('win32', {
    label: kind === 'desktop-card' ? 'desktop-card' : 'main', native: kind !== 'unsupported',
  });
  await renderBar();
  expect(container.querySelector('[aria-label="窗口控件"]')).toBeNull();
  expect(container.querySelector('header')!.className).not.toContain('app-region');
  await act(async () => { host?.send(closeRequested); button('折叠侧栏').click(); });
  expect(button('展开侧栏').getAttribute('aria-expanded')).toBe('false');
  if (host) expect(host.invoke).not.toHaveBeenCalled();
});
