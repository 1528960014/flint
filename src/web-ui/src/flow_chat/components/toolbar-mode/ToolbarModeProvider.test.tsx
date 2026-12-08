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

  it('morphs, toggles compact/expanded, and restores bounds via the Electron desktop-host bridge', async () => {
    const windowBridge = {
      getGeometry: vi.fn(async () => ({
        x: 100,
        y: 80,
        innerWidth: 1360,
        innerHeight: 880,
        outerWidth: 1360,
        outerHeight: 880,
        scaleFactor: 1,
        isMaximized: false,
        isDecorated: false,
      })),
      getCurrentMonitorWorkArea: vi.fn(async () => ({
        position: { x: 0, y: 0 },
        size: { width: 1920, height: 1080 },
        workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1040 } },
        scaleFactor: 1,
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
      width: TOOLBAR_EXPANDED_SIZE.width,
      height: TOOLBAR_EXPANDED_SIZE.height,
      unit: 'physical',
    });
    expect(windowBridge.setAlwaysOnTop).toHaveBeenCalledWith(true);
    expect(windowBridge.setSkipTaskbar).toHaveBeenCalledWith(true);
    // Undecorated window should not trigger redundant setDecorations(false)
    expect(windowBridge.setDecorations).not.toHaveBeenCalled();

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
      unit: 'physical',
    });
    expect(windowBridge.setPosition).toHaveBeenLastCalledWith({
      x: 100,
      y: 80,
      unit: 'physical',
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
