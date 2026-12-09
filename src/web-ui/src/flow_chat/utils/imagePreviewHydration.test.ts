import { describe, expect, it, vi } from 'vitest';
import {
  ImagePreviewHydrationCache,
  normalizeHydratableImagePath,
  resolveHydratableImageSource,
  sniffImageMimeTypeFromBase64,
} from './imagePreviewHydration';

function toBase64(bytes: number[]): string {
  return Buffer.from(bytes).toString('base64');
}

describe('imagePreviewHydration', () => {
  it('sniffs MIME types from magic bytes and falls back to explicit/extension MIME when unrecognized', () => {
    const pngBase64 = toBase64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const jpegBase64 = toBase64([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const gifBase64 = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary').toString('base64');
    const webpBase64 = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary').toString('base64');
    const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8').toString('base64');

    expect(sniffImageMimeTypeFromBase64(pngBase64)).toBe('image/png');
    expect(sniffImageMimeTypeFromBase64(jpegBase64)).toBe('image/jpeg');
    expect(sniffImageMimeTypeFromBase64(gifBase64)).toBe('image/gif');
    expect(sniffImageMimeTypeFromBase64(webpBase64)).toBe('image/webp');
    expect(sniffImageMimeTypeFromBase64(svgBase64)).toBe('image/svg+xml');
    expect(sniffImageMimeTypeFromBase64(Buffer.from('image', 'utf8').toString('base64'))).toBeNull();
  });

  it('normalizes file:// URIs on POSIX and Windows and never exposes file:// as inline img src', () => {
    expect(normalizeHydratableImagePath('file:///Users/alice/My%20Photo.png')).toBe('/Users/alice/My Photo.png');
    expect(normalizeHydratableImagePath('file:///C:/Users/alice/shot.png')).toBe('C:/Users/alice/shot.png');
    expect(normalizeHydratableImagePath('file://localhost/tmp/a.webp')).toBe('/tmp/a.webp');

    const fromFileDataUrl = resolveHydratableImageSource({
      dataUrl: 'file:///C:/Users/alice/pasted.png',
      thumbnailUrl: 'file:///C:/Users/alice/pasted.png',
    });
    expect(fromFileDataUrl.inlineDataUrl).toBeUndefined();
    expect(fromFileDataUrl.inlineThumbnailUrl).toBeUndefined();
    expect(fromFileDataUrl.hydratablePath).toBe('C:/Users/alice/pasted.png');

    const inline = resolveHydratableImageSource({
      dataUrl: 'data:image/png;base64,AA==',
      imagePath: '/tmp/a.png',
    });
    expect(inline.inlineDataUrl).toBe('data:image/png;base64,AA==');
    expect(inline.hydratablePath).toBe('/tmp/a.png');
  });

  it('deduplicates in-flight reads, isolates surface epochs, and enforces bounded LRU eviction', async () => {
    const cache = new ImagePreviewHydrationCache(2, 1024);
    const jpegBase64 = toBase64([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const readFileBase64 = vi.fn().mockResolvedValue(jpegBase64);

    // Concurrent calls for the same path share one IPC read and sniff JPEG magic bytes even without extension.
    const [first, second] = await Promise.all([
      cache.hydrate({ path: '/tmp/blob-1', surfaceEpoch: 1, readFileBase64 }),
      cache.hydrate({ path: '/tmp/blob-1', surfaceEpoch: 1, readFileBase64 }),
    ]);
    expect(first).toBe(`data:image/jpeg;base64,${jpegBase64}`);
    expect(second).toBe(first);
    expect(readFileBase64).toHaveBeenCalledTimes(1);

    // Touch /tmp/blob-2, then refresh /tmp/blob-1 so /tmp/blob-2 becomes LRU.
    await cache.hydrate({ path: '/tmp/blob-2', surfaceEpoch: 1, readFileBase64 });
    expect(cache.get('/tmp/blob-1', 1)).toBe(first);
    await cache.hydrate({ path: '/tmp/blob-3', surfaceEpoch: 1, readFileBase64 });

    expect(cache.size).toBe(2);
    expect(cache.get('/tmp/blob-1', 1)).toBe(first);
    expect(cache.get('/tmp/blob-2', 1)).toBeUndefined();
    expect(cache.get('/tmp/blob-3', 1)).toBeDefined();

    // Different surface epoch never reuses cached bytes from epoch 1.
    expect(cache.get('/tmp/blob-1', 2)).toBeUndefined();
  });

  it('does not let a cleared in-flight read displace a new preview for the same path', async () => {
    const cache = new ImagePreviewHydrationCache();
    let resolveOld!: (base64: string) => void;
    const old = cache.hydrate({ path: '/tmp/img.png', surfaceEpoch: 1,
      readFileBase64: () => new Promise(resolve => { resolveOld = resolve; }) });
    await Promise.resolve();
    cache.clear();
    const fresh = await cache.hydrate({ path: '/tmp/img.png', surfaceEpoch: 1,
      readFileBase64: async () => 'bmV3' });
    resolveOld('b2xk');
    expect(await old).not.toBe(fresh);
    expect(cache.get('/tmp/img.png', 1)).toBe(fresh);
    expect(cache.bytes).toBe(fresh.length);
  });

  it('evicts entries when total byte budget is exceeded and never caches rejected reads', async () => {
    const cache = new ImagePreviewHydrationCache(10, 80);
    const readFileBase64 = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValue('AAAAAAAAAAAAAAAAAAAA');

    await expect(cache.hydrate({ path: '/tmp/a.png', surfaceEpoch: 1, readFileBase64 })).rejects.toThrow('transient');
    expect(cache.size).toBe(0);

    const a = await cache.hydrate({ path: '/tmp/a.png', surfaceEpoch: 1, readFileBase64 });
    expect(a.length).toBeLessThanOrEqual(80);
    await cache.hydrate({ path: '/tmp/b.png', surfaceEpoch: 1, readFileBase64 });
    // Second entry forces eviction of first because 2 * ~42 > 80 bytes.
    expect(cache.size).toBe(1);
    expect(cache.get('/tmp/a.png', 1)).toBeUndefined();
    expect(cache.get('/tmp/b.png', 1)).toBeDefined();
  });
});
