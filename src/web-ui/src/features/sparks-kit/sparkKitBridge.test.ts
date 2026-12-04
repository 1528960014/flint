// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SPARK_KIT_HEIGHT_MESSAGE,
  SPARK_KIT_REQUEST_MESSAGE,
  SPARK_KIT_RESPONSE_MESSAGE,
  SPARK_KIT_THEME_MESSAGE,
  SPARK_KIT_THEME_STYLE_ID,
  SparkTemplateError,
  buildSparkKitDocument,
  clampSparkKitHeight,
  compileSparkJsx,
  createSparkKitBridgeFailure,
  createSparkKitBridgeSuccess,
  createSparkKitNonce,
  createSparkKitRuntimeScript,
  readSparkKitBridgeRequest,
  readSparkKitHeightMessage,
  resolveSparkKitTheme,
  subscribeSparkKitTheme,
  type SparkBridgeRequest,
  type SparkGuestClient,
  type SparkKitTheme,
} from './sparkKitBridge';
import { renderSparkKitThemeCss } from './sparkKitStyles';

const NONCE = 'test-nonce';

function setRootToken(name: string, value: string): void {
  document.documentElement.style.setProperty(name, value);
}

function resetRoot(): void {
  const root = document.documentElement;
  root.removeAttribute('data-openbitfun-appearance-mode');
  root.removeAttribute('data-openbitfun-appearance-revision');
  root.removeAttribute('data-openbitfun-appearance');
  root.removeAttribute('style');
}

interface SparkHostWindow extends Window {
  spark?: SparkGuestClient;
}

function guest(): SparkGuestClient {
  const hostWindow = window as SparkHostWindow;
  const value = hostWindow.spark;
  if (!value) throw new Error('guest Spark client was not installed');
  return value;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeEach(() => {
  resetRoot();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  const hostWindow = window as SparkHostWindow;
  delete hostWindow.spark;
  document.getElementById(SPARK_KIT_THEME_STYLE_ID)?.remove();
  resetRoot();
});

describe('Spark Kit appearance projection', () => {
  it('mirrors only host token families and resolves the explicit color scheme', () => {
    setRootToken('--openbitfun-color-content-primary', 'rgb(1, 2, 3)');
    setRootToken('--openbitfun-radius-lg', '12px');
    setRootToken('--spark-private', 'nope');
    document.documentElement.setAttribute('data-openbitfun-appearance-mode', 'light');

    const theme = resolveSparkKitTheme(document.documentElement, 'dark');

    expect(theme.colorScheme).toBe('light');
    expect(theme.tokens['--openbitfun-color-content-primary']).toBe('rgb(1, 2, 3)');
    expect(theme.tokens['--openbitfun-radius-lg']).toBe('12px');
    expect(theme.tokens['--spark-private']).toBeUndefined();
  });

  it('emits a compact root block and rejects values that could escape it', () => {
    const css = renderSparkKitThemeCss({
      colorScheme: 'dark',
      tokens: {
        '--openbitfun-color-accent-default': 'rgb(9, 9, 9)',
        '--openbitfun-color-danger-default': 'red;} </style><script>alert(1)</script>',
        '--unrelated-token': 'blue',
      },
    });

    expect(css).toBe(':root{color-scheme:dark;--openbitfun-color-accent-default:rgb(9, 9, 9)}');
  });

  it('re-resolves when a custom skin bumps the appearance revision and stops on dispose', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const listener = vi.fn<(theme: SparkKitTheme) => void>();

    const dispose = subscribeSparkKitTheme(host, 'dark', listener);
    setRootToken('--openbitfun-color-accent-default', 'rgb(4, 5, 6)');
    document.documentElement.setAttribute('data-openbitfun-appearance-revision', '7');
    await Promise.resolve();

    expect(listener).toHaveBeenCalled();
    const latest = listener.mock.calls.at(-1)?.[0];
    expect(latest?.tokens['--openbitfun-color-accent-default']).toBe('rgb(4, 5, 6)');

    dispose();
    const callsAfterDispose = listener.mock.calls.length;
    setRootToken('--openbitfun-color-accent-default', 'rgb(7, 8, 9)');
    document.documentElement.setAttribute('data-openbitfun-appearance-revision', '8');
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(callsAfterDispose);
    host.remove();
  });
});

describe('Spark Kit bridge protocol', () => {
  it('accepts only a matching nonce and known namespace', () => {
    const request = readSparkKitBridgeRequest({
      type: SPARK_KIT_REQUEST_MESSAGE,
      nonce: NONCE,
      id: 'request-1',
      namespace: 'items',
      method: 'list',
      args: [],
    }, NONCE);

    expect(request?.method).toBe('list');
    expect(readSparkKitBridgeRequest({ ...request, nonce: 'other' }, NONCE)).toBeNull();
    expect(readSparkKitBridgeRequest({ ...request, namespace: 'filesystem' }, NONCE)).toBeNull();
    expect(readSparkKitBridgeRequest({ ...request, method: 'drop' }, NONCE)).toBeNull();
  });

  it('builds matching success and failure responses', () => {
    const request: SparkBridgeRequest = {
      type: SPARK_KIT_REQUEST_MESSAGE,
      nonce: NONCE,
      id: 'request-2',
      namespace: 'workspace',
      method: 'getState',
      args: [],
    };

    expect(createSparkKitBridgeSuccess(request, { open: true })).toEqual({
      type: SPARK_KIT_RESPONSE_MESSAGE,
      nonce: NONCE,
      id: 'request-2',
      ok: true,
      result: { open: true },
    });
    expect(createSparkKitBridgeFailure(request, new Error('denied'))).toMatchObject({
      ok: false,
      error: 'denied',
      code: 'SPARK_BRIDGE_ERROR',
    });
  });

  it('reads and clamps height reports', () => {
    expect(readSparkKitHeightMessage({ type: SPARK_KIT_HEIGHT_MESSAGE, nonce: NONCE, height: 180.2 }))
      .toEqual({ type: SPARK_KIT_HEIGHT_MESSAGE, nonce: NONCE, height: 180.2 });
    expect(readSparkKitHeightMessage({ type: 'other', nonce: NONCE, height: 180 })).toBeNull();
    expect(clampSparkKitHeight(4)).toBe(80);
    expect(clampSparkKitHeight(500.2)).toBe(501);
    expect(clampSparkKitHeight(9_999)).toBe(2400);
  });

  it('creates nonces that are safe for a CSP nonce attribute', () => {
    expect(createSparkKitNonce()).toMatch(/^[A-Za-z0-9_-]+$/);
  });
});

describe('Spark Kit document builder', () => {
  it('keeps a full document shell but injects the strict CSP, runtime, and theme once', () => {
    const documentHtml = '<!doctype html><html><head></head><body><main>Full</main></body></html>';

    const built = buildSparkKitDocument({
      html: documentHtml,
      nonce: NONCE,
      colorScheme: 'light',
    });

    expect(countOccurrences(built, 'window.spark = guest')).toBe(1);
    expect(countOccurrences(built, 'Content-Security-Policy')).toBe(1);
    expect(countOccurrences(built, 'id="flint-spark-root"')).toBe(0);
    expect(built).toContain('<main>Full</main>');
    expect(built).toContain('color-scheme:light');
    expect(built.indexOf('Content-Security-Policy')).toBeLessThan(built.indexOf('<style'));
  });

  it('wraps an HTML fragment in exactly one root node', () => {
    const built = buildSparkKitDocument({
      html: '<section class="spark">Hi</section>',
      nonce: NONCE,
    });

    expect(countOccurrences(built, 'id="flint-spark-root"')).toBe(1);
    expect(countOccurrences(built, 'window.spark = guest')).toBe(1);
    expect(built).toContain('<section class="spark">Hi</section>');
    expect(built).toContain("connect-src 'none'");
  });

  it('compiles JSX to the offline DOM factory without adding a second root', () => {
    const built = buildSparkKitDocument({
      jsx: '<div className="card"><span>{1 + 2}</span></div>',
      nonce: NONCE,
    });

    expect(countOccurrences(built, 'id="flint-spark-root"')).toBe(1);
    expect(countOccurrences(built, '__flintSparkH')).toBe(2);
    expect(built).toContain('h("div",{"className":"card"}');
    expect(built).toContain('(1 + 2)');
  });

  it('escapes a user script terminator so it cannot break the document', () => {
    const built = buildSparkKitDocument({
      js: 'const value = "</script><img src=x>";',
      nonce: NONCE,
    });

    expect(built).not.toContain('</script><img');
    expect(built).toContain('<\\/script');
    expect(countOccurrences(built, 'id="flint-spark-root"')).toBe(1);
  });

  it('requires exactly one content form', () => {
    expect(() => buildSparkKitDocument({ nonce: NONCE })).toThrow(SparkTemplateError);
    expect(() => buildSparkKitDocument({
      html: '<p>a</p>',
      jsx: '<p>b</p>',
      nonce: NONCE,
    })).toThrow(SparkTemplateError);
  });
});

describe('offline JSX compiler', () => {
  it('keeps inline spaces and nested elements', () => {
    const expression = compileSparkJsx('<p className="lead">Hi <strong>there</strong></p>');

    expect(expression).toBe('h("p",{"className":"lead"},"Hi ",h("strong",null,"there"))');
  });

  it('supports fragments, spread props, and expression children', () => {
    const expression = compileSparkJsx('<div {...props}>{items.map(item => item.id)}</div>');

    expect(expression).toContain('...props');
    expect(expression).toContain('items.map(item => item.id)');
  });

  it('rejects components and malformed templates', () => {
    expect(() => compileSparkJsx('<SparkCard />')).toThrow(/Component <SparkCard> is not supported/);
    expect(() => compileSparkJsx('<div><span></div>')).toThrow(SparkTemplateError);
    expect(() => compileSparkJsx('plain text')).toThrow(SparkTemplateError);
  });
});

describe('guest runtime', () => {
  it('round-trips a bridge request through a host response', async () => {
    const postMessage = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    new Function(createSparkKitRuntimeScript({ nonce: NONCE, responseTimeoutMs: 100 }))();

    const pending = guest().flint.items.list({ limit: 1 });
    const request = postMessage.mock.calls
      .map(([message]) => readSparkKitBridgeRequest(message, NONCE))
      .find(Boolean);
    expect(request?.id).toBeTruthy();

    window.dispatchEvent(new MessageEvent('message', {
      data: {
        type: SPARK_KIT_RESPONSE_MESSAGE,
        nonce: NONCE,
        id: request?.id,
        ok: true,
        result: [{ id: 'note-1' }],
      },
    }));

    await expect(pending).resolves.toEqual([{ id: 'note-1' }]);
  });

  it('rejects explicitly when no host bridge answers', async () => {
    vi.useFakeTimers();
    vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    new Function(createSparkKitRuntimeScript({ nonce: NONCE, responseTimeoutMs: 10 }))();

    const pending = guest().db.query('select 1');
    const rejection = expect(pending).rejects.toMatchObject({
      code: 'SPARK_BRIDGE_UNAVAILABLE',
    });
    await vi.advanceTimersByTimeAsync(10);
    await rejection;
    vi.useRealTimers();
  });

  it('applies a pushed theme without rebuilding the document', () => {
    vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    new Function(createSparkKitRuntimeScript({ nonce: NONCE, responseTimeoutMs: 100 }))();

    window.dispatchEvent(new MessageEvent('message', {
      data: {
        type: SPARK_KIT_THEME_MESSAGE,
        nonce: NONCE,
        css: ':root{color-scheme:light;--openbitfun-color-content-primary:red}',
        colorScheme: 'light',
      },
    }));

    expect(document.getElementById(SPARK_KIT_THEME_STYLE_ID)?.textContent)
      .toContain('--openbitfun-color-content-primary:red');
    expect(guest().theme.colorScheme).toBe('light');
  });
});
