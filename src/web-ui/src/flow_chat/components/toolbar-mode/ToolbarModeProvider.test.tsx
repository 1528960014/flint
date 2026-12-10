// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlintDesktopHostBridge } from '@/infrastructure/desktop-host';
import {
  MAIN_WINDOW_MIN_SIZE,
  TOOLBAR_COMPACT_SIZE,
  TOOLBAR_EXPANDED_SIZE,
  useToolbarModeContext,
  type ToolbarModeContextType,
} from './ToolbarModeContext';
import { ToolbarModeProvider } from './ToolbarModeProvider';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const setTransientGeometryMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({
  systemAPI: {
    setMainWindowTransientGeometry: setTransientGeometryMock,
  },
}));

vi.mock('./ToolbarMode', () => ({
  ToolbarMode: () => null,
}));

describe('ToolbarModeProvider (desktop-host decoupled)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let latestContext: ToolbarModeContextType | null = null;

  const Probe: React.FC = () => {
    latestContext = useToolbarModeContext();
    return null;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    latestContext = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    delete window.__FLINT_DESKTOP_HOST__;
  });

  it.each([1, 1.5])('restores original Electron DIP bounds even after moving from a %sx display', async (sourceScale) => {
    let displayScale = sourceScale;
    const windowBridge = {
      getGeometry: vi.fn(async () => ({
        x: -1100 * displayScale,
        y: 80 * displayScale,
        innerWidth: 1360 * displayScale,
        innerHeight: 880 * displayScale,
        outerWidth: 1376 * displayScale,
        outerHeight: 920 * displayScale,
        scaleFactor: displayScale,
        isMaximized: false,
        isDecorated: false,
      })),
      getCurrentMonitorWorkArea: vi.fn(async () => ({
        position: { x: 0, y: 0 },
        size: { width: 1920 * displayScale, height: 1080 * displayScale },
        workArea: { position: { x: 0, y: 0 }, size: { width: 1920 * displayScale, height: 1040 * displayScale } },
        scaleFactor: displayScale,
      })),
      setMinSize: vi.fn(async () => {}),
      setSize: vi.fn(async () => {}),
      setPosition: vi.fn(async () => {}),
      setResizable: vi.fn(async () => {}),
      setAlwaysOnTop: vi.fn(async () => {}),
      setSkipTaskbar: vi.fn(async () => {}),
      setDecorations: vi.fn(async () => {}),
      setTitleBarStyle: vi.fn(async () => {}),
      maximize: vi.fn(async () => {}),
      unmaximize: vi.fn(async () => {}),
      center: vi.fn(async () => {}),
      setFocus: vi.fn(async () => {}),
    };

    const bridge: FlintDesktopHostBridge = {
      host: 'electron',
      protocolVersion: 1,
      platform: 'win32',
      transport: {
        invoke: vi.fn(),
        listen: vi.fn(() => () => {}),
      },
      window: windowBridge,
    };
    window.__FLINT_DESKTOP_HOST__ = bridge;

    act(() => {
      root.render(
        <ToolbarModeProvider>
          <Probe />
        </ToolbarModeProvider>,
      );
    });

    await act(async () => {
      await latestContext!.enableToolbarMode();
    });

    expect(latestContext?.isToolbarMode).toBe(true);
    expect(latestContext?.isExpanded).toBe(true);
    expect(setTransientGeometryMock).toHaveBeenCalledWith(true);
    expect(windowBridge.setSize).toHaveBeenCalledWith({
      width: TOOLBAR_EXPANDED_SIZE.width * sourceScale,
      height: TOOLBAR_EXPANDED_SIZE.height * sourceScale,
      unit: 'physical',
    });
    expect(windowBridge.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(windowBridge.setSkipTaskbar).toHaveBeenCalledWith(true);
    // Undecorated window should not trigger redundant setDecorations(false)
    expect(windowBridge.setDecorations).not.toHaveBeenCalled();

    // The floating toolbar has been moved to a 100% display.
    displayScale = 1;
    await act(async () => {
      await latestContext!.toggleExpanded();
    });

    expect(latestContext?.isExpanded).toBe(false);
    expect(windowBridge.setSize).toHaveBeenLastCalledWith({
      width: TOOLBAR_COMPACT_SIZE.width,
      height: TOOLBAR_COMPACT_SIZE.height,
      unit: 'physical',
    });

    await act(async () => {
      await latestContext!.disableToolbarMode();
    });

    expect(latestContext?.isToolbarMode).toBe(false);
    expect(latestContext?.isExpanded).toBe(false);
    expect(windowBridge.setMinSize).toHaveBeenCalledWith(null);
    expect(windowBridge.setSize).toHaveBeenLastCalledWith({
      width: 1360,
      height: 880,
      unit: 'logical',
    });
    expect(windowBridge.setPosition).toHaveBeenLastCalledWith({
      x: -1100,
      y: 80,
      unit: 'logical',
    });
    expect(windowBridge.setMinSize).toHaveBeenLastCalledWith({
      width: MAIN_WINDOW_MIN_SIZE.width,
      height: MAIN_WINDOW_MIN_SIZE.height,
      unit: 'logical',
    });
    expect(windowBridge.setAlwaysOnTop).toHaveBeenLastCalledWith(false);
    expect(setTransientGeometryMock).toHaveBeenLastCalledWith(false);
    expect(windowBridge.setFocus).toHaveBeenCalledOnce();
  });
});
