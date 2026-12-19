// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SparkIsland from './components/SparkIsland';
import SidebarSparkWidget from './components/SidebarSparkWidget';
import {
  registerSparkSurfaceDispatcher,
  useSparkSurfaceStore,
} from './sparkSurfaceStore';

describe('Spark 3.0 M2 declarative Island and SidebarWidget surfaces', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useSparkSurfaceStore.getState().resetAll();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders SparkIsland with live controls, collapses, dispatches actions, and dismisses cleanly', () => {
    const received: string[] = [];
    const unregister = registerSparkSurfaceDispatcher('flint-wave', (ev) => {
      received.push(ev.action);
    });

    useSparkSurfaceStore.getState().updateIsland('flint-wave', {
      title: 'Midnight Mica',
      subtitle: 'Flint Ambient Lab',
      playing: true,
      progress: 0.4,
      spectrum: [0.3, 0.7, 0.9, 0.5],
      actions: [
        { id: 'prev', label: '上一首', icon: 'prev' },
        { id: 'toggle', label: '暂停', icon: 'pause', primary: true },
        { id: 'next', label: '下一首', icon: 'next' },
      ],
    });

    act(() => {
      root.render(<SparkIsland />);
    });
    expect(container.textContent).toContain('Midnight Mica');

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="下一首"]')?.click();
    });
    expect(received).toContain('next');

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="收起灵动岛"]')?.click();
    });
    expect(useSparkSurfaceStore.getState().island?.collapsed).toBe(true);

    act(() => {
      container.querySelector<HTMLButtonElement>('button[title="展开灵动岛"]')?.click();
    });
    expect(useSparkSurfaceStore.getState().island?.collapsed).toBe(false);

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="关闭灵动岛"]')?.click();
    });
    expect(received).toContain('island.close');
    expect(useSparkSurfaceStore.getState().island).toBeNull();

    unregister();
  });

  it('renders SidebarSparkWidget and routes primary action & dismiss to the Spark dispatcher', () => {
    const received = vi.fn();
    const unregister = registerSparkSurfaceDispatcher('flint-focus', received);

    useSparkSurfaceStore.getState().updateSidebarWidget('flint-focus', {
      title: '番茄专注 · 24:10',
      subtitle: '专注模式',
      playing: true,
      progress: 0.65,
      primaryAction: { id: 'focus.toggle', label: '暂停计时', icon: 'pause' },
    });

    act(() => {
      root.render(<SidebarSparkWidget />);
    });
    expect(container.textContent).toContain('番茄专注 · 24:10');

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="暂停计时"]')?.click();
    });
    expect(received).toHaveBeenCalledWith({ action: 'focus.toggle', payload: undefined });

    act(() => {
      container.querySelector<HTMLButtonElement>('button[aria-label="收起侧栏迷你条"]')?.click();
    });
    expect(received).toHaveBeenCalledWith({ action: 'sidebar_widget.close', payload: undefined });
    expect(useSparkSurfaceStore.getState().sidebarWidget).toBeNull();

    unregister();
  });

  it('renders album cover thumbnails and live lyricLine on SparkIsland and SidebarSparkWidget', () => {
    useSparkSurfaceStore.getState().updateIsland('builtin-flint-wave', {
      title: '夜曲',
      subtitle: '周杰伦',
      lyricLine: '为你弹奏萧邦的夜曲',
      coverUrl: 'http://127.0.0.1:45123/cover/track1?token=abc',
      playing: true,
    });
    useSparkSurfaceStore.getState().updateSidebarWidget('builtin-flint-wave', {
      title: '夜曲',
      subtitle: '周杰伦',
      lyricLine: '为你弹奏萧邦的夜曲',
      coverUrl: 'http://127.0.0.1:45123/cover/track1?token=abc',
      playing: true,
    });

    act(() => {
      root.render(
        <>
          <SparkIsland />
          <SidebarSparkWidget />
        </>,
      );
    });

    expect(container.textContent).toContain('为你弹奏萧邦的夜曲');
    const covers = container.querySelectorAll<HTMLImageElement>('img.spark-island__cover, img.sidebar-spark-widget__cover');
    expect(covers.length).toBe(2);
    expect(covers[0].src).toBe('http://127.0.0.1:45123/cover/track1?token=abc');
  });
});
