// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  anchorClick: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string, options?: Record<string, unknown>) => options
      ? `${key}:${JSON.stringify(options)}`
      : key,
  }),
  i18nService: { t: (key: string) => key },
}));
vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@/shared/notification-system', () => ({
  notificationService: { success: vi.fn(), error: mocks.error },
}));
vi.mock('@/shared/context-menu-system/core/ContextMenuController', () => ({
  contextMenuController: { show: vi.fn() },
}));
import type * as ImageClipboardModule from '@/shared/utils/imageClipboard';

vi.mock('@/shared/utils/imageClipboard', async importOriginal => ({
  ...await importOriginal<typeof ImageClipboardModule>(),
  copyImageToClipboard: vi.fn(),
}));

import { ImageLightbox, type ImageLightboxState } from './ImageLightbox';

const GALLERY: ImageLightboxState = {
  source: 'data:image/png;base64,AAA',
  alt: 'First',
  gallery: [
    { source: 'data:image/png;base64,AAA', alt: 'First' },
    { source: 'data:image/png;base64,BBB', alt: 'Second' },
    { source: 'data:image/png;base64,CCC', alt: 'Third' },
  ],
};

function lightboxImage(): HTMLImageElement {
  return document.querySelector<HTMLImageElement>('.image-lightbox-stage img')!;
}

function controls(): Record<'out' | 'value' | 'in' | 'save', HTMLButtonElement> {
  const nodes = [...document.querySelectorAll<HTMLButtonElement>('.image-lightbox-toolbar .image-lightbox-control')];
  return { out: nodes[0], value: nodes[1], in: nodes[2], save: nodes[3] };
}

function press(key: string) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

describe('ImageLightbox navigation and zoom', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.fetch.mockReset().mockResolvedValue({
      ok: true,
      blob: async () => new Blob(['bytes'], { type: 'image/png' }),
    });
    mocks.anchorClick.mockReset();
    mocks.error.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(mocks.anchorClick);
    URL.createObjectURL = vi.fn(() => 'blob:image-lightbox-test');
    URL.revokeObjectURL = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.querySelectorAll('.image-lightbox').forEach(node => node.remove());
  });

  const render = (image: ImageLightboxState) => {
    act(() => root.render(<ImageLightbox image={image} onClose={() => undefined} />));
  };

  it('offers gallery navigation with a position badge', () => {
    render(GALLERY);

    expect(document.querySelector('.image-lightbox-position')?.textContent).toBe(
      'imageLightbox.position:{"index":1,"total":3}',
    );
    act(() => document.querySelector<HTMLButtonElement>('.image-lightbox-nav--next')!.click());
    expect(lightboxImage().src).toBe('data:image/png;base64,BBB');
    expect(document.querySelector('.image-lightbox-position')?.textContent).toContain('"index":2');

    press('ArrowRight');
    expect(lightboxImage().src).toBe('data:image/png;base64,CCC');

    press('ArrowLeft');
    press('ArrowLeft');
    expect(lightboxImage().src).toBe('data:image/png;base64,AAA');

    // One more step wraps past the first entry.
    press('ArrowLeft');
    expect(lightboxImage().src).toBe('data:image/png;base64,CCC');
  });

  it('hides navigation for a single image', () => {
    render({ source: GALLERY.source, alt: GALLERY.alt });
    expect(document.querySelector('.image-lightbox-nav')).toBeNull();
    expect(document.querySelector('.image-lightbox-position')).toBeNull();
  });

  it('zooms with the toolbar, keyboard and wheel, then resets on navigation', () => {
    render(GALLERY);
    const image = lightboxImage();
    expect(image.style.transform).toContain('scale(1)');
    expect(controls().out.disabled).toBe(true);

    act(() => controls().in.click());
    expect(controls().value.textContent).toBe('150%');
    expect(image.style.transform).toContain('scale(1.5)');

    press('+');
    expect(controls().value.textContent).toBe('200%');

    const wheel = new WheelEvent('wheel', { deltaY: -200, cancelable: true });
    act(() => {
      document.querySelector('.image-lightbox-stage')!.dispatchEvent(wheel);
    });
    expect(wheel.defaultPrevented).toBe(true);
    expect(parseInt(controls().value.textContent ?? '0', 10)).toBeGreaterThan(200);

    press('0');
    expect(controls().value.textContent).toBe('100%');
    expect(image.style.transform).toContain('scale(1)');

    act(() => controls().in.click());
    press('ArrowRight');
    expect(controls().value.textContent).toBe('100%');
  });

  it('fetches the current image bytes before saving', async () => {
    render(GALLERY);
    act(() => controls().save.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(mocks.fetch).toHaveBeenCalledWith(GALLERY.source);
    expect(mocks.anchorClick).toHaveBeenCalled();
    expect(mocks.error).not.toHaveBeenCalled();
  });

  it('reports a failed save instead of navigating to the source', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('offline'));
    render(GALLERY);

    act(() => controls().save.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(mocks.anchorClick).not.toHaveBeenCalled();
    expect(mocks.error).toHaveBeenCalledWith('imageLightbox.saveFailed', { duration: 4000 });
  });
});
