import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deliverSparkSurfaceAction,
  registerSparkSurfaceDispatcher,
  supportsSparkSurface,
  useSparkSurfaceStore,
} from './sparkSurfaceStore';
import { sparkSearchProvider } from '@/app/global-search/providers/sparkSearchProvider';
import { miniAppAPI, type MiniAppMeta } from '@/infrastructure/api/service-api/MiniAppAPI';

describe('Spark 3.0 M1 surface store, command queuing, and global search', () => {
  beforeEach(() => {
    useSparkSurfaceStore.getState().resetAll();
    vi.restoreAllMocks();
  });

  it('queues commands before mount and drains them immediately when a surface attaches', () => {
    const deliveredNow = deliverSparkSurfaceAction('flint-wave', {
      action: 'wave.next',
      payload: { step: 1 },
    });
    expect(deliveredNow).toBe(false);
    expect(useSparkSurfaceStore.getState().pendingCommands['flint-wave']).toHaveLength(1);

    const received: Array<{ action: string; payload?: Record<string, unknown> }> = [];
    const unregister = registerSparkSurfaceDispatcher('flint-wave', (event) => {
      received.push(event);
    });

    expect(received).toEqual([{ action: 'wave.next', payload: { step: 1 } }]);
    expect(useSparkSurfaceStore.getState().pendingCommands['flint-wave']).toBeUndefined();

    const deliveredLive = deliverSparkSurfaceAction('flint-wave', { action: 'wave.toggle' });
    expect(deliveredLive).toBe(true);
    expect(received).toHaveLength(2);
    expect(received[1].action).toBe('wave.toggle');

    unregister();
  });

  it('sanitizes island progress and spectrum bounds and clears scoped app surfaces cleanly', () => {
    const store = useSparkSurfaceStore.getState();
    store.updateIsland('flint-wave', {
      title: 'Midnight Mica',
      subtitle: 'Flint Ambient Lab',
      playing: true,
      progress: 1.5,
      spectrum: [0.2, 50, -3, 120],
    });
    store.updateSidebarWidget('flint-wave', {
      title: 'Midnight Mica',
      playing: true,
      spectrum: [10, 40, 80, 100],
    });
    store.setKeepAlive('flint-wave', true, 'audio');

    const snap = useSparkSurfaceStore.getState();
    expect(snap.island?.progress).toBe(1);
    expect(snap.island?.spectrum).toEqual([0.2, 0.5, 0, 1]);
    expect(snap.keepAliveApps['flint-wave']?.reason).toBe('audio');

    // Clearing another app must not disturb flint-wave.
    snap.clearIsland('other-spark');
    expect(useSparkSurfaceStore.getState().island?.appId).toBe('flint-wave');

    snap.clearAppSurfaces('flint-wave');
    expect(useSparkSurfaceStore.getState().island).toBeNull();
    expect(useSparkSurfaceStore.getState().sidebarWidget).toBeNull();
    expect(useSparkSurfaceStore.getState().keepAliveApps['flint-wave']).toBeUndefined();
  });

  it('defaults legacy sparks without declared surfaces to supporting stage and tile', () => {
    expect(supportsSparkSurface(undefined, 'stage')).toBe(true);
    expect(supportsSparkSurface(undefined, 'tile')).toBe(true);
    expect(supportsSparkSurface(undefined, 'pip')).toBe(false);
    expect(supportsSparkSurface(['stage', 'tile', 'pip'], 'pip')).toBe(true);
  });

  it('indexes Spark 3.0 declared commands in global search alongside Spark apps', async () => {
    const sampleApp: MiniAppMeta = {
      id: 'flint-wave',
      name: 'Flint Wave',
      description: 'Ambient music player',
      icon: 'music',
      category: 'media',
      tags: ['music'],
      version: 1,
      created_at: 1,
      updated_at: 1,
      permissions: {},
      spark_surfaces: {
        surfaces: ['stage', 'tile', 'island', 'sidebar_widget', 'command'],
        background_audio: true,
        commands: [
          {
            id: 'next',
            title: '下一首',
            description: '切到下一首音乐',
            action: 'wave.next',
            surface: 'island',
            keywords: ['切歌', 'next'],
          },
        ],
      },
    };
    vi.spyOn(miniAppAPI, 'listMiniApps').mockResolvedValue([sampleApp]);

    const res = await sparkSearchProvider.search(
      {
        rawQuery: '切歌',
        query: '切歌',
        scope: 'sparks',
        workspaces: [],
        currentWorkspace: null,
        limitPerGroup: 10,
        locale: 'zh-CN',
        tCommon: (k) => k,
        tCapabilities: (k) => k,
        tSettings: (k) => k,
      },
      new AbortController().signal,
    );

    const cmdItem = res.items.find((item) => item.id === 'spark-cmd:flint-wave:next');
    expect(cmdItem).toBeDefined();
    expect(cmdItem?.target).toEqual({
      kind: 'spark',
      appId: 'flint-wave',
      surface: 'island',
      commandAction: 'wave.next',
      title: 'Flint Wave',
    });
  });

  it('prevents dismissed island/sidebar cards from respawning on periodic updates and drops orphan keepAlive', () => {
    const store = useSparkSurfaceStore.getState();
    store.updateIsland('bilibili-lite', { title: 'B站极简版', playing: true });
    store.updateSidebarWidget('bilibili-lite', { title: 'B站极简版', playing: true });
    store.setKeepAlive('bilibili-lite', true, 'audio');

    store.dismissIsland('bilibili-lite');
    expect(useSparkSurfaceStore.getState().island).toBeNull();
    // Sidebar widget is still visible, so keepAlive remains until all projections are dismissed.
    expect(useSparkSurfaceStore.getState().keepAliveApps['bilibili-lite']).toBeDefined();

    // Periodic refresh from a background timer must not respawn the dismissed island.
    store.updateIsland('bilibili-lite', { title: 'B站极简版', playing: true, progress: 0.4 });
    expect(useSparkSurfaceStore.getState().island).toBeNull();

    store.dismissSidebarWidget('bilibili-lite');
    expect(useSparkSurfaceStore.getState().sidebarWidget).toBeNull();
    expect(useSparkSurfaceStore.getState().keepAliveApps['bilibili-lite']).toBeUndefined();

    // Periodic sidebar refresh is also blocked until the app resets its surface lifecycle.
    store.updateSidebarWidget('bilibili-lite', { title: 'B站极简版', playing: true });
    expect(useSparkSurfaceStore.getState().sidebarWidget).toBeNull();

    // Clearing surfaces resets dismissal so a fresh session can project again.
    store.clearAppSurfaces('bilibili-lite');
    store.updateIsland('bilibili-lite', { title: '新会话', playing: true });
    expect(useSparkSurfaceStore.getState().island?.title).toBe('新会话');
  });

  it('tracks visible surface counts cleanly to prevent SparkKeepAliveHost duplicate mounts', () => {
    const releaseStage = useSparkSurfaceStore.getState().registerVisibleSurface('flint-wave');
    const releaseTile = useSparkSurfaceStore.getState().registerVisibleSurface('flint-wave');
    expect(useSparkSurfaceStore.getState().visibleSurfaceCounts['flint-wave']).toBe(2);

    releaseStage();
    releaseStage(); // idempotent
    expect(useSparkSurfaceStore.getState().visibleSurfaceCounts['flint-wave']).toBe(1);

    releaseTile();
    expect(useSparkSurfaceStore.getState().visibleSurfaceCounts['flint-wave']).toBeUndefined();
  });
});
