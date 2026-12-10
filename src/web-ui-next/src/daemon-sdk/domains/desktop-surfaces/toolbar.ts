import { getMainWindowBridge } from '../../hostBridge';
import type { DesktopHostBridge } from '../../types/common';

export interface ToolbarSize {
  readonly width: number;
  readonly height: number;
}

/** Outer BrowserWindow bounds, in display-independent (logical) pixels. */
export interface ToolbarBounds extends ToolbarSize {
  readonly x: number;
  readonly y: number;
}

export interface ToolbarWindowGeometry {
  readonly bounds: ToolbarBounds;
  readonly maximized: boolean;
}

/** Main-window-only capability. No label argument, auxiliary windows or general invoke. */
export interface ToolbarWindowPort {
  readonly hasInsetTitleBar: boolean;
  getGeometry(): Promise<ToolbarWindowGeometry>;
  getWorkArea(): Promise<ToolbarBounds>;
  isFullscreen(): Promise<boolean>;
  isAlwaysOnTop(): Promise<boolean>;
  setTransientGeometry(transient: boolean): Promise<void>;
  setMinSize(size: ToolbarSize | null): Promise<void>;
  setBounds(bounds: ToolbarBounds): Promise<void>;
  setMaximized(maximized: boolean): Promise<void>;
  setAlwaysOnTop(value: boolean): Promise<void>;
  setSkipTaskbar(value: boolean): Promise<void>;
  focus(): Promise<void>;
}

type HostWindow = DesktopHostBridge['window'];
type Logical = { unit: 'logical' };

// These methods exist on the Electron preload but not in Next's shared bridge
// declaration. Keep the capability check here; do not widen every window role.
interface GeometryControls {
  getCurrentMonitorWorkArea(): Promise<{
    scaleFactor: number;
    workArea: { position: { x: number; y: number }; size: ToolbarSize };
  } | null>;
  setBounds(bounds: ToolbarBounds & Logical): Promise<void>;
  setMinSize(size: (ToolbarSize & Logical) | null): Promise<void>;
  setAlwaysOnTop(value: boolean): Promise<void>;
  setSkipTaskbar(value: boolean): Promise<void>;
}

function hasControls(win: HostWindow): win is HostWindow & GeometryControls {
  const methods: (keyof GeometryControls | keyof HostWindow)[] = [
    'getGeometry', 'getCurrentMonitorWorkArea', 'setBounds', 'setMinSize',
    'setAlwaysOnTop', 'setSkipTaskbar', 'isFullscreen', 'listOpenWindows',
    'maximize', 'unmaximize', 'setFocus',
  ];
  return methods.every(method => typeof Reflect.get(win, method) === 'function');
}

function logicalBounds({ x, y, width, height }: ToolbarBounds, scale: number): ToolbarBounds {
  if (![x, y, width, height, scale].every(Number.isFinite) || scale <= 0 || width <= 0 || height <= 0) {
    throw new Error('Invalid Electron window or display geometry');
  }
  const dip = (n: number) => Math.round(n / scale);
  return { x: dip(x), y: dip(y), width: Math.max(1, dip(width)), height: Math.max(1, dip(height)) };
}

// Separate controllers for the same native window must contend for the same port.
const ports = new WeakMap<HostWindow, ToolbarWindowPort>();

export function createElectronToolbarPort(): ToolbarWindowPort | null {
  const host = getMainWindowBridge();
  if (host?.host !== 'electron' || typeof host.transport?.invoke !== 'function') return null;
  const win = host.window;
  if (!hasControls(win)) return null;
  const existing = ports.get(win);
  if (existing) return existing;

  const port: ToolbarWindowPort = {
    hasInsetTitleBar: host.platform === 'darwin',
    async getGeometry() {
      const g = await win.getGeometry();
      if (typeof g.isMaximized !== 'boolean') throw new Error('Missing Electron maximize state');
      // setBounds uses the outer rect, unlike setSize (which sets content size).
      return {
        bounds: logicalBounds({ x: g.x, y: g.y, width: g.outerWidth, height: g.outerHeight }, g.scaleFactor),
        maximized: g.isMaximized,
      };
    },
    async getWorkArea() {
      const monitor = await win.getCurrentMonitorWorkArea();
      if (!monitor?.workArea) throw new Error('Display work area is unavailable');
      return logicalBounds({ ...monitor.workArea.position, ...monitor.workArea.size }, monitor.scaleFactor);
    },
    isFullscreen: () => win.isFullscreen(),
    async isAlwaysOnTop() {
      const main = (await win.listOpenWindows()).find(w => w.label === 'main' && w.kind === 'main');
      if (typeof main?.alwaysOnTop !== 'boolean') throw new Error('Main window is unavailable');
      return main.alwaysOnTop;
    },
    // Handled locally by Electron main. Await its reply even if an intent is
    // superseded: releasing the fence must not race an outstanding mutation.
    async setTransientGeometry(transient) {
      await host.transport.invoke('set_main_window_transient_geometry', { request: { transient } });
    },
    setMinSize: size => win.setMinSize(size && { ...size, unit: 'logical' }),
    setBounds: bounds => win.setBounds({ ...bounds, unit: 'logical' }),
    setMaximized: maximized => maximized ? win.maximize() : win.unmaximize(),
    setAlwaysOnTop: value => win.setAlwaysOnTop(value),
    setSkipTaskbar: value => win.setSkipTaskbar(value),
    focus: () => win.setFocus(),
  };
  ports.set(win, port);
  return port;
}
