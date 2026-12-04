// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  appearance: { mode: 'dark' as 'light' | 'dark' },
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  i18nService: { t: (key: string) => key },
}));
vi.mock('@/infrastructure/appearance', () => ({
  useAppearance: () => ({ current: mocks.appearance }),
}));

import {
  InlineSparkCard,
  type InlineSparkCardProps,
} from './InlineSparkCard';

const CONTENT = { html: '<section class="spark"><strong>42</strong></section>' };

function frame(): HTMLIFrameElement {
  return document.querySelector<HTMLIFrameElement>('.inline-spark-card__frame')!;
}

function actions(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>('.inline-spark-card__action')];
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
      data: { type: 'flint-spark:height', nonce, height },
      source: iframe.contentWindow,
    }));
  });
}

describe('InlineSparkCard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.appearance = { mode: 'dark' };
    document.documentElement.style.setProperty('--openbitfun-color-content-primary', 'rgb(1, 2, 3)');
    document.documentElement.setAttribute('data-openbitfun-appearance-mode', 'dark');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.documentElement.removeAttribute('data-openbitfun-appearance-mode');
    document.documentElement.removeAttribute('data-openbitfun-appearance-revision');
    document.documentElement.removeAttribute('style');
  });

  const render = (overrides: Partial<InlineSparkCardProps> = {}) => {
    act(() => root.render(
      <InlineSparkCard
        sparkId="spark-1"
        title="Weekly chart"
        content={CONTENT}
        {...overrides}
      />,
    ));
  };

  it('renders an opaque-origin sandbox with the host CSP and mirrored tokens', () => {
    render();

    const iframe = frame();
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    const srcdoc = iframe.getAttribute('srcdoc') ?? '';
    expect(srcdoc).toContain("default-src 'none'");
    expect(srcdoc).toContain("connect-src 'none'");
    expect(srcdoc).toContain('color-scheme:dark');
    expect(srcdoc).toContain('--openbitfun-color-content-primary:rgb(1, 2, 3)');
    expect(srcdoc).toContain(CONTENT.html);
    expect(iframe.title).toBe('card.frame.label: Weekly chart');
    expect(document.querySelector('.inline-spark-card')?.getAttribute('data-openbitfun-state')).toBe('ready');
  });

  it('keeps the three lifecycle actions disabled until the host supplies handlers', () => {
    render();

    expect(actions()).toHaveLength(3);
    for (const action of actions()) {
      expect(action.disabled).toBe(true);
      expect(action.getAttribute('title')).toBe('card.actions.unavailable');
    }
  });

  it('forwards pin, dock, and pop-out with the Spark id and reflects pressed state', () => {
    const onPin = vi.fn();
    const onDock = vi.fn();
    const onPopOut = vi.fn();
    render({ onPin, onDock, onPopOut, pinned: true, docked: true });

    const [pinButton, dockButton, popOutButton] = actions();
    expect(pinButton.getAttribute('aria-pressed')).toBe('true');
    expect(pinButton.getAttribute('aria-label')).toBe('card.actions.unpin');
    expect(dockButton.getAttribute('aria-pressed')).toBe('true');
    expect(dockButton.getAttribute('aria-label')).toBe('card.actions.undock');

    act(() => {
      pinButton.click();
      dockButton.click();
      popOutButton.click();
    });

    expect(onPin).toHaveBeenCalledWith('spark-1');
    expect(onDock).toHaveBeenCalledWith('spark-1');
    expect(onPopOut).toHaveBeenCalledWith('spark-1');
    expect(popOutButton.getAttribute('aria-label')).toBe('card.actions.popOut');
  });

  it('shows status and permission pills without hard-coded copy', () => {
    render({ status: 'running', permissions: ['fs', 'shell', 'net'] });

    const card = document.querySelector<HTMLElement>('.inline-spark-card')!;
    expect(card.getAttribute('data-openbitfun-state')).toBe('running');
    const status = document.querySelector<HTMLElement>('.inline-spark-card__status')!;
    expect(status.getAttribute('data-state')).toBe('running');
    expect(status.getAttribute('aria-label')).toBe('card.status.running');
    const permissions = [...document.querySelectorAll('.inline-spark-card__permission')];
    expect(permissions.map(node => node.textContent)).toEqual([
      'card.permissions.fs',
      'card.permissions.shell',
      'card.permissions.net',
    ]);
    expect(document.querySelector('.inline-spark-card__permissions')?.getAttribute('title'))
      .toBe('card.permissions.summary: card.permissions.fs, card.permissions.shell, card.permissions.net');
  });

  it('applies only matching, in-range height reports from its own frame', () => {
    render();

    const foreignFrame = document.createElement('iframe');
    document.body.appendChild(foreignFrame);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: { type: 'flint-spark:height', nonce: frameNonce(), height: 700 },
        source: foreignFrame.contentWindow,
      }));
    });
    expect(frame().style.getPropertyValue('block-size')).toBe('');

    sendHeight(320.4);
    expect(frame().style.getPropertyValue('block-size')).toBe('321px');

    sendHeight(999_999);
    expect(frame().style.getPropertyValue('block-size')).toBe('2400px');

    sendHeight(4);
    expect(frame().style.getPropertyValue('block-size')).toBe('80px');
    foreignFrame.remove();
  });

  it('pushes the current appearance instead of rebuilding the document', () => {
    render();
    const iframe = frame();
    const srcdoc = iframe.getAttribute('srcdoc');
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage');

    act(() => {
      document.documentElement.setAttribute('data-openbitfun-appearance-mode', 'light');
    });
    mocks.appearance = { mode: 'light' };
    render();

    expect(iframe.getAttribute('srcdoc')).toBe(srcdoc);
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'flint-spark:theme',
        nonce: frameNonce(),
        colorScheme: 'light',
        css: expect.stringContaining('color-scheme:light'),
      }),
      '*',
    );
  });

  it('answers guest bridge requests and rejects when no host handler exists', async () => {
    const onBridgeRequest = vi.fn(async () => [{ id: 'note-1' }]);
    render({ onBridgeRequest });
    const iframe = frame();
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage');
    const nonce = frameNonce();

    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'flint-spark:request',
          nonce,
          id: 'request-1',
          namespace: 'items',
          method: 'list',
          args: [],
        },
        source: iframe.contentWindow,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onBridgeRequest).toHaveBeenCalledWith(expect.objectContaining({ id: 'request-1', method: 'list' }));
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'flint-spark:response', id: 'request-1', ok: true, result: [{ id: 'note-1' }] }),
      '*',
    );
  });

  it('rejects a bridge request immediately when the host has no handler', () => {
    render();
    const iframe = frame();
    const postMessage = vi.spyOn(iframe.contentWindow!, 'postMessage');

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'flint-spark:request',
          nonce: frameNonce(),
          id: 'request-2',
          namespace: 'items',
          method: 'list',
          args: [],
        },
        source: iframe.contentWindow,
      }));
    });

    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'flint-spark:response',
        id: 'request-2',
        ok: false,
        code: 'SPARK_BRIDGE_UNAVAILABLE',
        error: 'card.bridgeUnavailable',
      }),
      '*',
    );
  });

  it('shows a skeleton while streaming and a localized error for an invalid template', () => {
    render({ isStreaming: true, content: {} });
    expect(document.querySelector('.inline-spark-card__frame')).toBeNull();
    expect(document.querySelector('.inline-spark-card__skeleton')?.getAttribute('aria-busy')).toBe('true');

    render({ isStreaming: false, content: { jsx: '<div>' } });
    expect(document.querySelector('.inline-spark-card__frame')).toBeNull();
    expect(document.querySelector('.inline-spark-card__error')?.textContent).toBe('card.renderError');
  });
});
