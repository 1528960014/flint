// @vitest-environment jsdom
import { act, type PropsWithChildren, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const startup = vi.hoisted(() => ({
  appearance: { initialize: vi.fn(), hydrateCatalog: vi.fn() },
  skin: { initialize: vi.fn(), hydrateCatalog: vi.fn() },
  files: { start: vi.fn() },
  render: vi.fn<(tree: ReactNode) => void>(),
  warn: vi.fn(),
}));

vi.mock('./infrastructure/appearance', () => ({ appearanceService: startup.appearance, localSkinFiles: startup.files }));
vi.mock('./infrastructure/visual-skin/runtimeInstance', () => ({ skinRuntime: startup.skin }));
// Hold the scheduled React tree until the test explicitly commits it to a real root.
vi.mock('react-dom/client', () => ({ default: { createRoot: () => ({ render: startup.render }) } }));
vi.mock('./app/startup/MainApplicationRoot', () => ({ default: () => <main>Main window</main> }));
vi.mock('./app/components/DesktopCard/DesktopCardWindow', () => ({ default: () => <main>Desktop card</main> }));
vi.mock('./app/components/AppErrorBoundary', () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock('./infrastructure/i18n/providers/I18nProvider', () => ({ I18nProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('./infrastructure/design-system', () => ({ OpenBitFunDesignSystemProvider: ({ children }: PropsWithChildren) => children }));
vi.mock('./shared/utils/logger', () => ({
  bootstrapLogger: vi.fn(), initLogger: vi.fn(),
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: startup.warn, error: vi.fn() }),
}));
vi.mock('./shared/utils/startupTrace', () => ({ startupTrace: { markPhase: vi.fn(), flushSummary: vi.fn() } }));
vi.mock('./infrastructure/diagnostics', () => ({ installDiagnosticsDebugHandle: vi.fn(), startWebPerformanceObservers: vi.fn() }));
vi.mock('./shared/utils/globalErrorHandlers', () => ({ installGlobalErrorHandlers: vi.fn() }));
vi.mock('./shared/utils/motionPreference', () => ({ installInteractionModalityTracking: vi.fn() }));
vi.mock('../../shared/text-input/textInputGuard', () => ({ installTextInputGuard: () => () => {} }));
vi.mock('./shared/utils/startupTaskScheduling', async importOriginal => ({
  ...await importOriginal<typeof import('./shared/utils/startupTaskScheduling')>(),
  scheduleAfterStartupSignal: vi.fn(), // Unrelated post-overlay systems.
}));

function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

const { createRoot } = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
let root: Root | undefined;
let frames: FrameRequestCallback[];
async function advanceFrame() {
  frames.splice(0).forEach(callback => callback(performance.now()));
  await vi.dynamicImportSettled();
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  frames = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(async () => {
  await act(() => root?.unmount());
  root = undefined;
  vi.unstubAllGlobals();
});

it.each([
  ['/', 'Main window'],
  ['/?openbitfunWindow=desktop-card', 'Desktop card'],
])('starts both selections together and discovers catalogs only after the first commit and paint: %s', async (url, title) => {
  window.history.replaceState(null, '', url);
  const appearance = gate();
  const skin = gate();
  const applyVisual = vi.fn();
  startup.appearance.initialize.mockReturnValue(appearance.promise);
  startup.skin.initialize.mockImplementation(async ({ afterAppearance }: { afterAppearance: Promise<void> }) => {
    await afterAppearance;
    applyVisual();
    await skin.promise;
  });
  const failedScan = new Error('catalog unavailable');
  startup.appearance.hydrateCatalog.mockRejectedValue(failedScan);

  await import('./main');
  await vi.dynamicImportSettled();
  expect(startup.appearance.initialize).toHaveBeenCalledWith({ deferCatalog: true });
  expect(startup.skin.initialize).toHaveBeenCalledWith({ afterAppearance: expect.any(Promise), deferCatalog: true });
  expect(applyVisual).not.toHaveBeenCalled();
  expect(startup.render).not.toHaveBeenCalled();

  appearance.open();
  await vi.waitFor(() => expect(applyVisual).toHaveBeenCalledOnce());
  expect(startup.render).not.toHaveBeenCalled();
  skin.open();
  await vi.waitFor(() => expect(startup.render).toHaveBeenCalledOnce());

  const scans = [startup.appearance.hydrateCatalog, startup.skin.hydrateCatalog, startup.files.start];
  await advanceFrame();
  scans.forEach(scan => expect(scan).not.toHaveBeenCalled());
  root = createRoot(document.getElementById('root')!);
  await act(() => root!.render(startup.render.mock.calls[0][0]));
  expect(document.querySelector('main')?.textContent).toBe(title);
  await advanceFrame(); // First paint opportunity; no catalog work in this frame.
  scans.forEach(scan => expect(scan).not.toHaveBeenCalled());

  await advanceFrame();
  scans.forEach(scan => expect(scan).toHaveBeenCalledOnce());
  expect(startup.warn).toHaveBeenCalledWith('Deferred appearance discovery failed', { error: failedScan });
  expect(document.querySelector('main')?.textContent).toBe(title);
});

it('does not scan behind a main window splash that still hides the first React commit', async () => {
  window.history.replaceState(null, '', '/');
  document.body.insertAdjacentHTML('beforeend', '<div id="openbitfun-startup-overlay"></div>');
  await import('./main');
  await vi.waitFor(() => expect(startup.render).toHaveBeenCalledOnce());
  const scheduling = await import('./shared/utils/startupTaskScheduling');
  const actual = await vi.importActual<typeof scheduling>('./shared/utils/startupTaskScheduling');
  vi.mocked(scheduling.scheduleAfterStartupSignal).mockImplementation(actual.scheduleAfterStartupSignal);
  root = createRoot(document.getElementById('root')!);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(() => root!.render(startup.render.mock.calls[0][0]));
    // A slow workspace may outlast the generic startup signal's fallback timer.
    await vi.advanceTimersByTimeAsync(15_000);
  } finally { vi.useRealTimers(); }

  await advanceFrame();
  await advanceFrame();
  expect(startup.appearance.hydrateCatalog).not.toHaveBeenCalled();
  expect(startup.skin.hydrateCatalog).not.toHaveBeenCalled();
  document.getElementById('openbitfun-startup-overlay')!.remove();
  window.dispatchEvent(new Event('openbitfun:startup-overlay-hidden'));
  await advanceFrame();
  await advanceFrame();
  expect(startup.appearance.hydrateCatalog).toHaveBeenCalledOnce();
  expect(startup.skin.hydrateCatalog).toHaveBeenCalledOnce();
});

it('still waits for appearance before rendering if skin initialization rejects early', async () => {
  const appearance = gate();
  startup.appearance.initialize.mockReturnValue(appearance.promise);
  startup.skin.initialize.mockRejectedValue(new Error('skin storage unavailable'));

  await import('./main');
  await vi.dynamicImportSettled();
  expect(startup.skin.initialize).toHaveBeenCalledOnce();
  expect(startup.render).not.toHaveBeenCalled();

  appearance.open();
  await vi.waitFor(() => expect(startup.render).toHaveBeenCalledOnce());
});
