// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CdpScreencastClient, computeCdpModifiers } from './cdpScreencastClient';

class FakeWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: Array<Record<string, unknown>> = [];
  private listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, cb: (event: { data?: string }) => void) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, cb: (event: { data?: string }) => void) {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      arr.filter(fn => fn !== cb),
    );
  }

  emit(type: string, event: { data?: string } = {}) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(event);
    }
  }

  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit('open');
  }

  send(raw: string) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    this.sent.push(parsed);
    if (typeof parsed.id === 'number') {
      queueMicrotask(() => {
        this.emit('message', {
          data: JSON.stringify({ id: parsed.id, result: {} }),
        });
      });
    }
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close');
  }
}

describe('CdpScreencastClient', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    FakeWebSocket.instances = [];
    // @ts-expect-error test double
    globalThis.WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  it('starts screencast, acks frames, tracks URL changes, and forwards input', async () => {
    const frames: string[] = [];
    const urls: string[] = [];
    const client = new CdpScreencastClient('ws://127.0.0.1:9333/devtools/page/abc', {
      onFrame: frame => frames.push(frame.data),
      onUrlChanged: url => urls.push(url),
    });

    const connectPromise = client.connect({
      width: 1200,
      height: 800,
      deviceScaleFactor: 1,
      initialUrl: 'https://github.com/Wei-Shaw/su',
      currentTargetUrl: 'about:blank',
    });

    const ws = FakeWebSocket.instances[0];
    expect(ws).toBeDefined();
    ws.open();
    await connectPromise;

    const methods = ws.sent.map(m => m.method);
    expect(methods).toContain('Page.enable');
    expect(methods).toContain('Emulation.setDeviceMetricsOverride');
    expect(methods).toContain('Page.startScreencast');
    expect(methods).toContain('Page.navigate');

    // Simulate incoming screencast frame
    ws.emit('message', {
      data: JSON.stringify({
        method: 'Page.screencastFrame',
        params: {
          data: 'ZmFrZS1qcGVn',
          sessionId: 42,
          metadata: { deviceWidth: 1200, deviceHeight: 800 },
        },
      }),
    });

    expect(frames).toEqual(['ZmFrZS1qcGVn']);
    expect(ws.sent.some(m => m.method === 'Page.screencastFrameAck')).toBe(true);

    // Simulate navigation event
    ws.emit('message', {
      data: JSON.stringify({
        method: 'Page.frameNavigated',
        params: { frame: { id: 'main', url: 'https://github.com/Wei-Shaw/su' } },
      }),
    });
    expect(urls).toEqual(['https://github.com/Wei-Shaw/su']);

    // Input forwarding
    client.dispatchMouseEvent({ type: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 });
    client.insertText('你好世界');
    expect(ws.sent.some(m => m.method === 'Input.dispatchMouseEvent')).toBe(true);
    expect(ws.sent.some(m => m.method === 'Input.insertText')).toBe(true);

    client.dispose();
    expect(ws.sent.some(m => m.method === 'Page.stopScreencast')).toBe(true);
  });

  it('computes CDP modifier bitmask accurately', () => {
    expect(computeCdpModifiers({ altKey: true, ctrlKey: true, shiftKey: true })).toBe(1 | 2 | 8);
    expect(computeCdpModifiers({ metaKey: true })).toBe(4);
  });
});

vi.mock('@/infrastructure/api/service-api/FingerprintBrowserAPI', () => ({
  fingerprintBrowserAPI: {
    getStatus: vi.fn().mockResolvedValue({ installed: false, enabled: false }),
    openPreviewTarget: vi.fn(),
    launchProfile: vi.fn(),
  },
}));

vi.mock('@/infrastructure/api/service-api/SystemAPI', () => ({
  systemAPI: { openExternal: vi.fn() },
}));

vi.mock('@/shared/notification-system', () => ({
  notificationService: { error: vi.fn(), success: vi.fn(), info: vi.fn() },
}));

import BrowserPreviewPanel from './BrowserPreviewPanel';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('BrowserPreviewPanel iframe fallback', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders iframe directly for localhost URLs without external hint', async () => {
    await act(async () => {
      root.render(<BrowserPreviewPanel url="http://127.0.0.1:18086/readyz" />);
    });

    const iframe = container.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('src')).toBe('http://127.0.0.1:18086/readyz');
    expect(container.querySelector('.openbitfun-browser-preview__hint')).toBeNull();
  });
});
