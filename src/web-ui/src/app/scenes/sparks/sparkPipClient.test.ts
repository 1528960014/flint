import { beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { openDesktopAuxiliaryWindow } from '@/infrastructure/desktop-host/window';
import { isDesktopRuntime, isElectronRuntime } from '@/infrastructure/runtime';
import { closeSparkPipWindow, openSparkPipWindow, snapSparkPipWindow } from './sparkPipClient';
import { useSparkSurfaceStore } from './sparkSurfaceStore';

vi.mock('@/infrastructure/api/service-api/ApiClient', () => ({ api: { invoke: vi.fn() } }));
vi.mock('@/infrastructure/runtime', () => ({ isDesktopRuntime: vi.fn(), isElectronRuntime: vi.fn() }));
vi.mock('@/infrastructure/desktop-host/window', () => ({ openDesktopAuxiliaryWindow: vi.fn() }));

const pip = () => useSparkSurfaceStore.getState().pip;
const invoke = vi.mocked(api.invoke);

function deferInvoke() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  invoke.mockReturnValueOnce(new Promise<void>((yes, no) => { resolve = yes; reject = no; }));
  return { resolve, reject };
}

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(null);
  vi.mocked(isDesktopRuntime).mockReturnValue(true);
  vi.mocked(isElectronRuntime).mockReturnValue(false);
  vi.mocked(openDesktopAuxiliaryWindow).mockReset();
  useSparkSurfaceStore.getState().resetAll();
});

it('uses the promise-returning Electron window IPC, not the early legacy acknowledgement', async () => {
  vi.mocked(isElectronRuntime).mockReturnValue(true);
  const open = vi.mocked(openDesktopAuxiliaryWindow);
  type Summary = Awaited<ReturnType<typeof openDesktopAuxiliaryWindow>>;
  let finish!: (summary: Summary) => void;
  open.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = openSparkPipWindow({ appId: 'timer' });
  expect(pip()?.visible).toBe(false);
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ label: 'spark-pip', kind: 'spark-pip', url: 'spark://timer.localhost/?surface=pip' }));
  expect(invoke).not.toHaveBeenCalled();
  finish({ label: 'spark-pip', kind: 'spark-pip', title: 'timer', visible: true, focused: true, alwaysOnTop: true });
  await pending;
  expect(pip()?.visible).toBe(true);
  open.mockRejectedValueOnce(new Error('Chromium load failed'));
  await expect(openSparkPipWindow({ appId: 'other' })).rejects.toThrow('Chromium load failed');
  expect(pip()).toBeNull();
});

it('publishes visibility only after native open and clears a failed reuse', async () => {
  const load = deferInvoke();
  const opened = openSparkPipWindow({ appId: 'timer', title: ' Timer ', corner: 'bl' });
  expect(invoke).toHaveBeenCalledWith('flint_spark_pip_open', { request: {
    appId: 'timer', title: 'Timer', corner: 'bl', url: 'spark://timer.localhost/?surface=pip',
    width: undefined, height: undefined,
  } });
  expect(pip()?.visible).toBe(false);
  load.resolve();
  await opened;
  expect(pip()).toMatchObject({ appId: 'timer', visible: true });

  const reuse = deferInvoke();
  const failed = openSparkPipWindow({ appId: 'other' });
  expect(pip()).toMatchObject({ appId: 'other', visible: false, corner: 'bl' });
  reuse.reject(new Error('load failed'));
  await expect(failed).rejects.toThrow('load failed');
  expect(pip()).toBeNull();
});

it('ignores older success and failure for the same app without revealing or clearing the winner', async () => {
  const first = deferInvoke();
  const staleSuccess = openSparkPipWindow({ appId: 'same', title: 'first' });
  const second = deferInvoke();
  const staleFailure = openSparkPipWindow({ appId: 'same', title: 'second' });
  const last = deferInvoke();
  const winner = openSparkPipWindow({ appId: 'same', title: 'last' });
  first.resolve();
  await staleSuccess;
  expect(pip()).toMatchObject({ title: 'last', visible: false });
  last.resolve();
  await winner;
  second.reject(new Error('superseded'));
  await expect(staleFailure).rejects.toThrow('superseded');
  expect(pip()).toMatchObject({ title: 'last', visible: true });
});

it('close invalidates pending open; its late reply cannot clear a reopened window', async () => {
  const load = deferInvoke();
  const pending = openSparkPipWindow({ appId: 'old' });
  const close = deferInvoke();
  const closing = closeSparkPipWindow();
  expect(invoke).toHaveBeenLastCalledWith('flint_spark_pip_close');
  load.resolve();
  await pending;
  expect(pip()).toBeNull();
  await openSparkPipWindow({ appId: 'new' });
  close.resolve();
  await closing;
  expect(pip()).toMatchObject({ appId: 'new', visible: true });
});

it('failed snap and close preserve the confirmed projection', async () => {
  await openSparkPipWindow({ appId: 'timer', corner: 'tl' });
  const confirmed = pip();
  invoke.mockRejectedValueOnce(new Error('snap failed'));
  await expect(snapSparkPipWindow('br')).rejects.toThrow('snap failed');
  expect(pip()).toBe(confirmed);
  invoke.mockRejectedValueOnce(new Error('close failed'));
  await expect(closeSparkPipWindow()).rejects.toThrow('close failed');
  expect(pip()).toBe(confirmed);
  await closeSparkPipWindow();
  expect(pip()).toBeNull();
});

it('orders snap confirmations within an open and ignores snaps from a previous open', async () => {
  const load = deferInvoke();
  const opened = openSparkPipWindow({ appId: 'timer' });
  const first = deferInvoke();
  const earlier = snapSparkPipWindow('bl');
  expect(pip()?.corner).toBe('br');
  await snapSparkPipWindow('tl');
  load.resolve();
  await opened;
  first.resolve();
  await earlier;
  expect(pip()).toMatchObject({ corner: 'tl', visible: true });

  const old = deferInvoke();
  const oldSnap = snapSparkPipWindow('tr');
  await openSparkPipWindow({ appId: 'next', corner: 'br' });
  old.resolve();
  await oldSnap;
  expect(pip()).toMatchObject({ appId: 'next', corner: 'br' });
});

it('does not report a visible native window outside the desktop runtime', async () => {
  vi.mocked(isDesktopRuntime).mockReturnValue(false);
  await expect(openSparkPipWindow({ appId: 'timer' })).rejects.toThrow(/desktop/);
  expect(pip()).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it('a closed event from the prior window during reopen cannot swallow the new confirmation', async () => {
  await openSparkPipWindow({ appId: 'old' });
  await closeSparkPipWindow();
  const load = deferInvoke();
  const reopening = openSparkPipWindow({ appId: 'new' });
  // SparkIsland receives the old native spark-pip-closed notification.
  useSparkSurfaceStore.getState().setPipState(null);
  await snapSparkPipWindow('tl');
  expect(pip()).toBeNull();
  load.resolve();
  await reopening;
  expect(pip()).toMatchObject({ appId: 'new', corner: 'tl', visible: true });
});

it('rejects unsafe appId and non-http(s)/spark URLs across all desktop runtimes', async () => {
  await expect(openSparkPipWindow({ appId: '../escape' })).rejects.toThrow(/Invalid Spark PiP app id/);
  await expect(openSparkPipWindow({ appId: 'timer', url: 'javascript:alert(1)' })).rejects.toThrow(/Invalid Spark PiP URL/);
  await expect(openSparkPipWindow({ appId: 'timer', url: 'file:///C:/Windows/System32/calc.exe' })).rejects.toThrow(/Invalid Spark PiP URL/);
  expect(invoke).not.toHaveBeenCalled();
});
