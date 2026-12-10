import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElectronToolbarPort, type ToolbarBounds, type ToolbarSize } from '@/daemon-sdk/domains/desktop-surfaces/toolbar';
import { setDesktopHostBridgeOverrideForTests } from '@/daemon-sdk/hostBridge';
import type { DesktopHostBridge } from '@/daemon-sdk/types/common';
import { ToolbarModeController } from './toolbarMode';

const original = { x: -1280, y: 80, width: 1100, height: 720 };
const minimum = { width: 800, height: 600 };
type Logical = { unit: 'logical' };

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { open, promise };
}

// Model the real preload: getGeometry exposes only the CURRENT outer rect
// and a distinct content size, scaled by the current display. No normal getter.
function electron(maximized = false, top = false) {
  const state = {
    normal: { ...original }, area: { x: -1440, y: 32, width: 1440, height: 860 }, scale: 1.5,
    maximized, minimum: { ...minimum } as ToolbarSize | null, transient: false, top, skip: false,
  };
  const writes: string[] = [];
  const unguarded: string[] = [];
  const released: { bounds: ToolbarBounds; maximized: boolean }[] = [];
  function write(name: string) {
    writes.push(name);
    if (!state.transient) unguarded.push(name);
  }
  const invoke = vi.fn(async (command: string, args: { request: { transient: boolean } }) => {
    if (command !== 'set_main_window_transient_geometry') throw new Error('Unexpected command');
    state.transient = args.request.transient;
    writes.push('transient:' + state.transient);
    if (!state.transient) released.push({ bounds: { ...state.normal }, maximized: state.maximized });
    return null;
  });
  const win = {
    label: 'main', supportsNativeControls: true,
    isFullscreen: vi.fn(async () => false),
    listOpenWindows: vi.fn(async () => [{ label: 'main', kind: 'main', alwaysOnTop: state.top }]),
    getGeometry: vi.fn(async () => {
      const { x, y, width, height } = state.maximized ? state.area : state.normal;
      return {
        x: Math.round(x * state.scale), y: Math.round(y * state.scale),
        outerWidth: Math.round(width * state.scale), outerHeight: Math.round(height * state.scale),
        innerWidth: Math.round((width - 16) * state.scale), innerHeight: Math.round((height - 40) * state.scale),
        isMaximized: state.maximized, scaleFactor: state.scale,
      };
    }),
    getCurrentMonitorWorkArea: vi.fn(async () => {
      const { x, y, width, height } = state.area;
      return {
        position: { x: 0, y: 0 }, size: { width: 3000, height: 2100 }, scaleFactor: state.scale,
        workArea: {
          position: { x: x * state.scale, y: y * state.scale },
          size: { width: width * state.scale, height: height * state.scale },
        },
      };
    }),
    setBounds: vi.fn(async ({ x, y, width, height, unit }: ToolbarBounds & Logical) => {
      write('bounds');
      if (unit !== 'logical' || state.maximized) throw new Error('Invalid setBounds');
      state.normal = { x, y, width, height };
    }),
    setMinSize: vi.fn(async (s: (ToolbarSize & Logical) | null) => {
      write('minimum');
      if (s && s.unit !== 'logical') throw new Error('Invalid setMinSize');
      state.minimum = s && { width: s.width, height: s.height };
    }),
    setAlwaysOnTop: vi.fn(async (value: boolean) => { write('top'); state.top = value; }),
    setSkipTaskbar: vi.fn(async (value: boolean) => { write('taskbar'); state.skip = value; }),
    unmaximize: vi.fn(async () => { write('unmaximize'); state.maximized = false; }),
    maximize: vi.fn(async () => { write('maximize'); state.maximized = true; }),
    setFocus: vi.fn(async () => { write('focus'); }),
  };
  // Only these preload capabilities are provided. Production must not require
  // daemon readiness, filesystem, dialogs or an unrestricted secondary window.
  const host = { host: 'electron', platform: 'win32', transport: { invoke }, window: win };
  setDesktopHostBridgeOverrideForTests(host as unknown as DesktopHostBridge);
  return { state, win, invoke, writes, unguarded, released };
}

afterEach(() => setDesktopHostBridgeOverrideForTests(undefined));

describe('ToolbarModeController with the Electron main-window port', () => {
  it.each([false, true])('restores true normal outer DIP bounds across monitors (initially maximized: %s)', async maximized => {
    const { state, win, invoke, writes, unguarded, released } = electron(maximized, maximized);
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({ mode: 'expanded', busy: false, error: null });
    expect(invoke).toHaveBeenCalledWith('set_main_window_transient_geometry', { request: { transient: true } });
    expect(writes[0]).toBe('transient:true');
    expect(win.unmaximize).toHaveBeenCalledTimes(maximized ? 1 : 0);
    expect(state).toMatchObject({
      transient: true, maximized: false, top: true, skip: true,
      normal: { x: -500, y: 192, width: 480, height: 680 },
    });

    // Drag the toolbar onto a 100% monitor above the primary; expand/collapse
    // must use its work area and anchor, not the original monitor or screen size.
    state.scale = 1;
    state.area = { x: 0, y: -768, width: 1024, height: 720 };
    state.normal = { x: 400, y: -700, width: 450, height: 590 };
    expect(await controller.setExpanded(false)).toBe(true);
    expect(state.normal).toEqual({ x: 150, y: -250, width: 700, height: 140 });
    expect(await controller.enter()).toBe(true); // already floating: do not recapture
    expect(await controller.setExpanded(true)).toBe(true);
    expect(state.normal).toEqual({ x: 370, y: -748, width: 480, height: 680 });
    expect(released).toEqual([]);

    expect(await controller.exit()).toBe(true);
    expect(controller.getSnapshot().mode).toBe('normal');
    expect(state).toMatchObject({
      normal: original, minimum, maximized, transient: false, skip: false, top: maximized,
    });
    expect(win.setBounds).toHaveBeenLastCalledWith({ ...original, unit: 'logical' });
    expect(win.setMinSize).toHaveBeenCalledWith(null);
    expect(writes.slice(-2)).toEqual(['focus', 'transient:false']);
    expect(released).toEqual([{ bounds: original, maximized }]);
    expect(unguarded).toEqual([]);
  });

  it('fits the actual work area, including its negative origin and a screen smaller than the minimum', async () => {
    const { state } = electron();
    state.area = { x: -600, y: -420, width: 360, height: 320 };
    state.scale = 1.25;
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(true);
    expect(state.normal).toEqual({ x: -580, y: -400, width: 320, height: 280 });
    expect(state.minimum).toEqual({ width: 320, height: 280 });
    expect(await controller.dispose()).toBe(true);
  });

  it('refuses missing, card, auxiliary and incomplete bridges without any native writes', async () => {
    setDesktopHostBridgeOverrideForTests(null);
    expect(createElectronToolbarPort()).toBeNull();
    const { win, writes } = electron();
    for (const label of ['desktop-card-7', 'spark-pip-1']) {
      win.label = label;
      expect(new ToolbarModeController().getSnapshot().available).toBe(false);
    }
    win.label = 'main';
    win.supportsNativeControls = false;
    expect(createElectronToolbarPort()).toBeNull();
    win.supportsNativeControls = true;
    Reflect.deleteProperty(win, 'setBounds');
    expect(await new ToolbarModeController().enter()).toBe(false);
    expect(writes).toEqual([]);
  });

  it('does not morph a fullscreen window or invent bounds on a failed unmaximize', async () => {
    const { win, writes, released } = electron(true);
    win.isFullscreen.mockResolvedValueOnce(true);
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(false);
    expect(writes).toEqual([]);
    win.unmaximize.mockResolvedValueOnce(undefined); // asynchronous WM still reports maximized
    expect(await controller.enter()).toBe(false);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(released).toEqual([{ bounds: original, maximized: true }]);
    expect(controller.getSnapshot().mode).toBe('normal');
  });

  it('never writes geometry on missing capture or a lost begin-fence ACK', async () => {
    const { win, invoke, writes, state } = electron();
    invoke.mockImplementationOnce(async () => { state.transient = true; throw new Error('lost ACK'); });
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(false);
    expect(writes).toEqual(['transient:false']);
    expect(state.transient).toBe(false);
    win.getGeometry.mockRejectedValueOnce(new Error('window gone'));
    expect(await controller.enter()).toBe(false);
    expect(writes).toEqual(['transient:false', 'transient:true', 'transient:false']);
    expect(win.setBounds).not.toHaveBeenCalled();
  });

  it('rolls back a partly applied activation and reports the native error', async () => {
    const { win, state, released, unguarded } = electron(true);
    win.setSkipTaskbar.mockImplementationOnce(async value => { state.skip = value; throw new Error('taskbar denied'); });
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(false);
    expect(controller.getSnapshot()).toMatchObject({ mode: 'normal', error: 'taskbar denied', busy: false });
    expect(state).toMatchObject({ maximized: true, minimum, skip: false, top: false, normal: original });
    expect(released).toEqual([{ bounds: original, maximized: true }]);
    expect(unguarded).toEqual([]);
  });

  it('a resize failure rolls back to normal without publishing a successful compact state', async () => {
    const { win, released } = electron();
    const controller = new ToolbarModeController();
    await controller.enter();
    const modes: string[] = [];
    const off = controller.listen(() => modes.push(controller.getSnapshot().mode));
    win.setBounds.mockRejectedValueOnce(new Error('resize rejected'));
    expect(await controller.setExpanded(false)).toBe(false);
    expect(modes).not.toContain('compact');
    expect(controller.getSnapshot()).toMatchObject({ mode: 'normal', error: 'resize rejected' });
    expect(released).toEqual([{ bounds: original, maximized: false }]);
    off();
  });

  it('keeps the fence and original snapshot after partial rollback; only exit can retry', async () => {
    const { win, state, released, unguarded } = electron(true);
    win.setFocus.mockRejectedValueOnce(new Error('activation lost focus'));
    win.setBounds.mockImplementationOnce(async ({ x, y, width, height }) => { state.normal = { x, y, width, height }; });
    win.setBounds.mockResolvedValueOnce(undefined); // restore write acknowledged, but not applied
    const controller = new ToolbarModeController();
    expect(await controller.enter()).toBe(false);
    expect(controller.getSnapshot().mode).toBe('recovery');
    expect(state.transient).toBe(true);
    expect(released).toEqual([]);
    expect(await controller.enter()).toBe(false);
    expect(await controller.setExpanded(true)).toBe(false);
    expect(await controller.exit()).toBe(true);
    expect(released).toEqual([{ bounds: original, maximized: true }]);
    expect(unguarded).toEqual([]);
  });

  it('does not replay geometry outside the fence after a lost release ACK', async () => {
    const { invoke, writes, state, unguarded } = electron();
    const controller = new ToolbarModeController();
    await controller.enter();
    invoke.mockImplementationOnce(async () => { state.transient = false; throw new Error('release ACK lost'); });
    expect(await controller.exit()).toBe(false);
    expect(controller.getSnapshot().mode).toBe('recovery');
    const count = writes.length;
    expect(await controller.exit()).toBe(true);
    expect(writes.slice(count)).toEqual(['transient:false']);
    expect(unguarded).toEqual([]);
  });

  it('serializes native receipts: exit supersedes queued resizes but waits for an in-flight write', async () => {
    const { win, state, released, unguarded } = electron();
    const started = latch(), finish = latch();
    const setBounds = win.setBounds.getMockImplementation()!;
    win.setBounds.mockImplementationOnce(async value => {
      started.open();
      await finish.promise;
      await setBounds(value);
    });
    const controller = new ToolbarModeController();
    const entering = controller.enter();
    expect(controller.enter()).toBe(entering);
    await started.promise;
    const compact = controller.setExpanded(false);
    const exiting = controller.exit();
    expect(controller.exit()).toBe(exiting);
    expect(state.transient).toBe(true);
    expect(released).toEqual([]);
    finish.open();
    expect(await Promise.all([entering, compact, exiting])).toEqual([false, false, true]);
    expect(win.setSkipTaskbar).not.toHaveBeenCalledWith(true);
    expect(released).toEqual([{ bounds: original, maximized: false }]);
    expect(unguarded).toEqual([]);
  });

  it('two controllers cannot capture or release each other’s floating geometry', async () => {
    const { released } = electron();
    const first = new ToolbarModeController(), second = new ToolbarModeController();
    expect(await Promise.all([first.enter(), second.enter()])).toEqual([true, false]);
    await second.exit();
    expect(released).toEqual([]);
    await first.exit();
    expect(await second.enter()).toBe(true);
    expect(await second.dispose()).toBe(true);
    expect(released).toEqual(Array(2).fill({ bounds: original, maximized: false }));
  });

  it('disposal invalidates a pending capture and all future float intents', async () => {
    const { win, writes } = electron();
    const started = latch(), finish = latch();
    win.isFullscreen.mockImplementationOnce(async () => { started.open(); await finish.promise; return false; });
    const controller = new ToolbarModeController();
    const entering = controller.enter();
    await started.promise;
    const closing = controller.dispose();
    expect(await controller.enter()).toBe(false);
    finish.open();
    expect(await Promise.all([entering, closing])).toEqual([false, true]);
    expect(writes).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({ mode: 'normal', available: false, busy: false });
  });
});
