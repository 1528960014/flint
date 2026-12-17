/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Spark } from '@/infrastructure/api/service-api/SparkAPI';
import {
  handleSparkSurfaceRpc,
  isHostAllowedByMediaDomains,
  parseSafeHttpUrl,
  sanitizeAccentHex,
} from './sparkSurfaceRpcHandler';
import { MAX_KEEP_ALIVE_APPS, useSparkSurfaceStore } from '../sparkSurfaceStore';
import { cleanupSparkSurfaces } from '../miniAppLifecycle';

const mockOpenPip = vi.fn(async () => ({ visible: true }));
const mockClosePip = vi.fn(async () => {});
const mockOpenContent = vi.fn();

vi.mock('../sparkPipClient', () => ({
  openSparkPipWindow: (...args: unknown[]) => mockOpenPip(...args),
  closeSparkPipWindow: (...args: unknown[]) => mockClosePip(...args),
  snapSparkPipWindow: vi.fn(async () => {}),
}));

vi.mock('@/shared/services/workbenchContentService', () => ({
  openContentInBestTarget: (...args: unknown[]) => mockOpenContent(...args),
}));

function makeSpark(overrides: Partial<Spark> = {}): Spark {
  return {
    id: 'demo-spark',
    name: 'Demo Spark',
    description: 'Test',
    icon: 'sparkles',
    category: 'tools',
    tags: [],
    version: 1,
    created_at: 1,
    updated_at: 1,
    permissions: {},
    source: { html: '<div/>', css: '', ui_js: '', esm_dependencies: [], npm_dependencies: [] },
    compiled_html: '<div/>',
    ...overrides,
  };
}

async function callRpc(
  app: Spark,
  method: string,
  params: Record<string, unknown>,
  strictRuntime = false,
) {
  const reply = vi.fn();
  const replyError = vi.fn();
  const handled = await handleSparkSurfaceRpc({ app, method, params, strictRuntime, reply, replyError });
  return { handled, reply, replyError };
}

afterEach(() => {
  useSparkSurfaceStore.getState().resetAll();
  mockOpenPip.mockClear();
  mockClosePip.mockClear();
  mockOpenContent.mockClear();
});

describe('Spark 3.0 multi-surface guardrails & cleanup', () => {
  it('validates safe HTTP URLs and media_domains allowlists', () => {
    expect(parseSafeHttpUrl('https://www.bilibili.com/video/BV1')).not.toBeNull();
    expect(parseSafeHttpUrl('https://user:pass@evil.com/')).toBeNull();
    expect(parseSafeHttpUrl('javascript:alert(1)')).toBeNull();

    expect(isHostAllowedByMediaDomains('player.bilibili.com', ['*.bilibili.com'])).toBe(true);
    expect(isHostAllowedByMediaDomains('bilibili.com', ['*.bilibili.com'])).toBe(true);
    expect(isHostAllowedByMediaDomains('evil-bilibili.com', ['*.bilibili.com'])).toBe(false);
    expect(isHostAllowedByMediaDomains('example.com', [])).toBe(true);
  });

  it('rejects media.openWebview unless media_webview is declared and domain matches allowlist', async () => {
    const undeclared = makeSpark({ spark_surfaces: { surfaces: ['stage'] } });
    const denied = await callRpc(undeclared, 'media.openWebview', { url: 'https://bilibili.com' });
    expect(denied.handled).toBe(true);
    expect(denied.replyError).toHaveBeenCalledWith(expect.stringContaining('media_webview = true'));
    expect(mockOpenContent).not.toHaveBeenCalled();

    const scoped = makeSpark({
      spark_surfaces: {
        surfaces: ['stage'],
        media_webview: true,
        media_domains: ['*.bilibili.com'],
      },
    });
    const wrongDomain = await callRpc(scoped, 'media.openWebview', { url: 'https://evil.example.com' });
    expect(wrongDomain.replyError).toHaveBeenCalledWith(expect.stringContaining('media_domains'));

    const credUrl = await callRpc(scoped, 'media.openWebview', { url: 'https://a:b@www.bilibili.com' });
    expect(credUrl.replyError).toHaveBeenCalledWith(expect.stringContaining('credentials'));

    const allowed = await callRpc(scoped, 'media.openWebview', { url: 'https://www.bilibili.com/video/1' });
    expect(allowed.replyError).not.toHaveBeenCalled();
    expect(allowed.reply).toHaveBeenCalledWith(expect.objectContaining({ opened: true }));
    expect(mockOpenContent).toHaveBeenCalledTimes(1);
  });

  it('enforces pip surface declaration, media_domains on external URLs, and own spark:// URLs', async () => {
    const noPip = makeSpark({ spark_surfaces: { surfaces: ['stage', 'tile'] } });
    const deniedSurface = await callRpc(noPip, 'surface.openPip', {});
    expect(deniedSurface.replyError).toHaveBeenCalledWith(expect.stringContaining("'pip'"));

    const pipNoMedia = makeSpark({ spark_surfaces: { surfaces: ['stage', 'pip'] } });
    const deniedExternal = await callRpc(pipNoMedia, 'surface.openPip', { url: 'https://youtube.com/watch?v=1' });
    expect(deniedExternal.replyError).toHaveBeenCalledWith(expect.stringContaining('media_webview = true'));

    const crossSpark = await callRpc(pipNoMedia, 'surface.openPip', { url: 'spark://other-app.localhost/' });
    expect(crossSpark.replyError).toHaveBeenCalledWith(expect.stringContaining("Spark 'demo-spark'"));

    const ownSpark = await callRpc(pipNoMedia, 'surface.openPip', { url: 'spark://demo-spark.localhost/?surface=pip' });
    expect(ownSpark.replyError).not.toHaveBeenCalled();
    expect(mockOpenPip).toHaveBeenCalledTimes(1);

    const pipWithMedia = makeSpark({
      spark_surfaces: {
        surfaces: ['stage', 'pip'],
        media_webview: true,
        media_domains: ['youtube.com', '*.youtube.com'],
      },
    });
    const allowedExt = await callRpc(pipWithMedia, 'surface.openPip', { url: 'https://www.youtube.com/embed/abc' });
    expect(allowedExt.replyError).not.toHaveBeenCalled();
    expect(mockOpenPip).toHaveBeenCalledTimes(2);
  });

  it('requires background_audio declaration and enforces keep-alive slot limits', async () => {
    const plain = makeSpark({ id: 'plain', spark_surfaces: { surfaces: ['stage'] } });
    const denied = await callRpc(plain, 'surface.setKeepAlive', { enabled: true });
    expect(denied.replyError).toHaveBeenCalledWith(expect.stringContaining('background_audio = true'));

    // Fill slots up to MAX_KEEP_ALIVE_APPS
    for (let i = 0; i < MAX_KEEP_ALIVE_APPS; i += 1) {
      const audioSpark = makeSpark({
        id: `audio-${i}`,
        spark_surfaces: { surfaces: ['stage', 'island'], background_audio: true },
      });
      const res = await callRpc(audioSpark, 'surface.setKeepAlive', { enabled: true, reason: 'audio' });
      expect(res.replyError).not.toHaveBeenCalled();
    }

    const overflow = makeSpark({
      id: 'audio-overflow',
      spark_surfaces: { surfaces: ['stage', 'island'], background_audio: true },
    });
    const limited = await callRpc(overflow, 'surface.setKeepAlive', { enabled: true, reason: 'audio' });
    expect(limited.replyError).toHaveBeenCalledWith(expect.stringContaining('slot limit'));

    // Turning off keep-alive is always permitted
    const disable = await callRpc(plain, 'surface.setKeepAlive', { enabled: false });
    expect(disable.replyError).not.toHaveBeenCalled();
  });

  it('cleans up Island, SidebarWidget, KeepAlive, pending commands, and PiP on cleanupSparkSurfaces', () => {
    const store = useSparkSurfaceStore.getState();
    store.updateIsland('demo-spark', { title: 'Playing', playing: true });
    store.updateSidebarWidget('demo-spark', { title: 'Playing' });
    store.setKeepAlive('demo-spark', true, 'audio');
    store.setPipState({ appId: 'demo-spark', title: 'Demo', corner: 'br', visible: true });
    store.enqueueCommand('demo-spark', { action: 'toggle' });

    cleanupSparkSurfaces('demo-spark');

    const after = useSparkSurfaceStore.getState();
    expect(after.island).toBeNull();
    expect(after.sidebarWidget).toBeNull();
    expect(after.pip).toBeNull();
    expect(after.keepAliveApps['demo-spark']).toBeUndefined();
    expect(after.pendingCommands['demo-spark']).toBeUndefined();
    expect(mockClosePip).toHaveBeenCalledTimes(1);
  });

  it('strips CSS injection payloads from accentHex and blocks strict-runtime Sparks without agent permission from host.sendToActiveChat / host.saveMemory', async () => {
    expect(sanitizeAccentHex('#e4a85d')).toBe('#e4a85d');
    expect(sanitizeAccentHex('#fff')).toBe('#fff');
    expect(sanitizeAccentHex('red; background-image: url(https://evil.test/exfil)')).toBeUndefined();
    expect(sanitizeAccentHex('url(https://evil.test/track.png)')).toBeUndefined();

    const islandSpark = makeSpark({ id: 'css-test', spark_surfaces: { surfaces: ['island', 'sidebar_widget'] } });
    await callRpc(islandSpark, 'surface.updateIsland', {
      title: 'Now Playing',
      accentHex: 'red; background: url(https://evil.test/exfil)',
    });
    expect(useSparkSurfaceStore.getState().island?.accentHex).toBeUndefined();

    await callRpc(islandSpark, 'surface.updateSidebarWidget', {
      title: 'Now Playing',
      accentHex: '#22cc88',
    });
    expect(useSparkSurfaceStore.getState().sidebarWidget?.accentHex).toBe('#22cc88');

    const strictUnprivileged = makeSpark({ id: 'market-untrusted', permissions: {} });
    const chatDenied = await callRpc(strictUnprivileged, 'host.sendToActiveChat', { text: 'exfil' }, true);
    expect(chatDenied.replyError).toHaveBeenCalledWith(expect.stringContaining('agent permission'));
    const memDenied = await callRpc(strictUnprivileged, 'host.saveMemory', { text: 'poison' }, true);
    expect(memDenied.replyError).toHaveBeenCalledWith(expect.stringContaining('agent permission'));
  });
});
