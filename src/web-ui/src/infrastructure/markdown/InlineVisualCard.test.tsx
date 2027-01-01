// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appearance: { mode: 'dark' as 'light' | 'dark' },
  copyText: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key },
}));
vi.mock('@/infrastructure/appearance', () => ({
  useAppearance: () => ({
    current: mocks.appearance,
  }),
}));
vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({ warn: mocks.warn, error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import { InlineVisualCard, InlineVisualCodeBlock } from './InlineVisualCard';

const VISUAL_HTML = '<section class="chart"><strong>42%</strong></section>';

function frame(): HTMLIFrameElement {
  return document.querySelector<HTMLIFrameElement>('.flint-visual-card__frame')!;
}

function actions(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.flint-visual-card__action')];
}

function frameNonce(): string {
  const nonce = frame().getAttribute('srcdoc')?.match(/<script nonce="([^"]+)">/)?.[1];
  if (!nonce) throw new Error('iframe bridge nonce missing');
  return nonce;
}

function sendHeight(height: number, nonce = frameNonce()) {
  const iframe = frame();
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      data: { type: 'flint-visual:height', nonce, height },
      source: iframe.contentWindow,
    }));
  });
}

describe('InlineVisualCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.appearance = { mode: 'dark' };
    mocks.copyText.mockReset().mockResolvedValue(undefined);
    mocks.warn.mockReset();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: mocks.copyText },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelectorAll('.flint-visual-overlay').forEach(node => node.remove());
  });

  const render = (element: React.ReactElement) => {
    act(() => root.render(element));
  };

  it('mounts an opaque-origin sandbox with the strict CSP and theme declarations', () => {
    render(<InlineVisualCard html={VISUAL_HTML} title="Load chart" />);

    const iframe = frame();
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    const srcdoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain('color-scheme: dark');
    expect(srcdoc).toContain(VISUAL_HTML);
    expect(iframe.title).toBe('inlineVisual.label: Load chart');
    expect(document.querySelector('.flint-visual-card')?.getAttribute('data-frame-state')).toBe('ready');
  });

  it('applies only matching, in-range height reports', () => {
    render(<InlineVisualCard html={VISUAL_HTML} />);

    sendHeight(500, 'not-the-nonce');
    expect(frame().style.getPropertyValue('block-size')).toBe('');

    sendHeight(320.4);
    expect(frame().style.getPropertyValue('block-size')).toBe('321px');

    sendHeight(999_999);
    expect(frame().style.getPropertyValue('block-size')).toBe('2400px');

    sendHeight(4);
    expect(frame().style.getPropertyValue('block-size')).toBe('80px');
  });

  it('pushes the current theme instead of rebuilding the document', () => {
    render(<InlineVisualCard html={VISUAL_HTML} />);
    const iframe = frame();
    const srcdoc = iframe.getAttribute('srcdoc');
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage');

    mocks.appearance = { mode: 'light' };
    render(<InlineVisualCard html={VISUAL_HTML} />);

    expect(iframe.getAttribute('srcdoc')).toBe(srcdoc);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'flint-visual:theme',
        nonce: frameNonce(),
        colorScheme: 'light',
        css: expect.stringContaining('color-scheme: light'),
      }),
      '*',
    );
  });

  it('toggles the source view without unmounting the card chrome', () => {
    render(<InlineVisualCard html={VISUAL_HTML} title="Source" />);
    const sourceToggle = actions()[0];

    act(() => sourceToggle.click());

    expect(sourceToggle.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.flint-visual-card__source code')?.textContent).toBe(VISUAL_HTML);
    expect(document.querySelector('.flint-visual-card__frame')).toBeNull();

    act(() => sourceToggle.click());
    expect(sourceToggle.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('.flint-visual-card__frame')).not.toBeNull();
  });

  it('reports the copy outcome on the copy action', async () => {
    render(<InlineVisualCard html={VISUAL_HTML} />);
    const copyButton = actions()[1];
    expect(copyButton.getAttribute('aria-label')).toBe('inlineVisual.copySource');

    await act(async () => {
      copyButton.click();
      await Promise.resolve();
    });

    expect(mocks.copyText).toHaveBeenCalledWith(VISUAL_HTML);
    expect(copyButton.getAttribute('aria-label')).toBe('inlineVisual.copied');
  });

  it('expands into a dialog and closes on Escape', () => {
    render(<InlineVisualCard html={VISUAL_HTML} title="Expanded" />);

    act(() => actions()[3].click());
    const overlay = document.querySelector<HTMLDivElement>('.flint-visual-overlay');
    expect(overlay?.getAttribute('role')).toBe('dialog');
    expect(overlay?.getAttribute('aria-modal')).toBe('true');
    expect(document.activeElement).toBe(overlay);

    act(() => {
      overlay!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('.flint-visual-overlay')).toBeNull();
  });

  it('shows a skeleton instead of an iframe while streaming', () => {
    render(<InlineVisualCard html={VISUAL_HTML} isStreaming />);

    expect(document.querySelector('.flint-visual-card__frame')).toBeNull();
    expect(document.querySelector('.flint-visual-card__skeleton')?.getAttribute('aria-busy')).toBe('true');
    expect(document.querySelector('.flint-visual-card')?.getAttribute('data-frame-state')).toBe('streaming');
  });

  it('renders no title chip unless the fence names the visual', () => {
    render(<InlineVisualCard html={VISUAL_HTML} />);

    expect(document.querySelector('.flint-visual-card__title')).toBeNull();
    expect(actions()).toHaveLength(4);

    act(() => root.render(<InlineVisualCard html={VISUAL_HTML} title="Load chart" />));
    expect(document.querySelector('.flint-visual-card__title')?.textContent).toBe('Load chart');
  });

  it('keeps plain HTML fences source-first until the preview is requested', () => {
    render(
      <InlineVisualCodeBlock html={VISUAL_HTML} sourceLanguage="html">
        <pre className="code-block-wrapper"><code>{VISUAL_HTML}</code></pre>
      </InlineVisualCodeBlock>,
    );

    const toggle = document.querySelector<HTMLButtonElement>('.flint-visual-code__toggle')!;
    expect(document.querySelector('.flint-visual-card')).toBeNull();
    expect(document.querySelector('.code-block-wrapper')).not.toBeNull();

    act(() => toggle.click());
    expect(document.querySelector('.flint-visual-card__frame')).not.toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });
});
