/**
 * Lightweight loopback CDP WebSocket client for live in-app Screencast
 * rendering and interactive mouse/keyboard/IME forwarding.
 */

export interface ScreencastFrameMetadata {
  offsetTop?: number;
  pageScaleFactor?: number;
  deviceWidth: number;
  deviceHeight: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
  timestamp?: number;
}

export interface ScreencastFrame {
  data: string;
  metadata: ScreencastFrameMetadata;
  sessionId: number;
}

export interface CdpScreencastCallbacks {
  onFrame: (frame: ScreencastFrame) => void;
  onUrlChanged?: (url: string) => void;
  onStateChange?: (state: 'connecting' | 'connected' | 'closed' | 'error', detail?: string) => void;
}

type PendingCall = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
};

const SPECIAL_KEY_CODES: Record<string, { keyCode: number; code: string; text?: string }> = {
  Enter: { keyCode: 13, code: 'Enter', text: '\r' },
  Backspace: { keyCode: 8, code: 'Backspace' },
  Tab: { keyCode: 9, code: 'Tab' },
  Escape: { keyCode: 27, code: 'Escape' },
  Delete: { keyCode: 46, code: 'Delete' },
  ArrowLeft: { keyCode: 37, code: 'ArrowLeft' },
  ArrowUp: { keyCode: 38, code: 'ArrowUp' },
  ArrowRight: { keyCode: 39, code: 'ArrowRight' },
  ArrowDown: { keyCode: 40, code: 'ArrowDown' },
  Home: { keyCode: 36, code: 'Home' },
  End: { keyCode: 35, code: 'End' },
  PageUp: { keyCode: 33, code: 'PageUp' },
  PageDown: { keyCode: 34, code: 'PageDown' },
  ' ': { keyCode: 32, code: 'Space', text: ' ' },
};

export function computeCdpModifiers(e: {
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}): number {
  let mask = 0;
  if (e.altKey) mask |= 1;
  if (e.ctrlKey) mask |= 2;
  if (e.metaKey) mask |= 4;
  if (e.shiftKey) mask |= 8;
  return mask;
}

export class CdpScreencastClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private disposed = false;
  private viewport = { width: 1024, height: 720, dpr: 1 };

  constructor(
    private readonly wsUrl: string,
    private readonly callbacks: CdpScreencastCallbacks,
  ) {}

  async connect(options: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    initialUrl?: string;
    currentTargetUrl?: string;
  }): Promise<void> {
    this.viewport = {
      width: Math.max(320, Math.round(options.width)),
      height: Math.max(240, Math.round(options.height)),
      dpr: Math.min(2, Math.max(1, options.deviceScaleFactor ?? 1)),
    };
    this.callbacks.onStateChange?.('connecting');

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(handshakeTimer);
        ws.removeEventListener('open', handleOpen);
        ws.removeEventListener('error', handleInitError);
        ws.removeEventListener('close', handleInitClose);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const handleOpen = () => finish();
      const handleInitError = () => finish(new Error('无法连接到指纹浏览器 CDP WebSocket'));
      const handleInitClose = () =>
        finish(new Error(this.disposed ? 'CDP client disposed' : '指纹浏览器 CDP WebSocket 在握手阶段已关闭'));

      const handshakeTimer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // Ignore close failures on timed-out handshake
        }
        finish(new Error('连接指纹浏览器 CDP WebSocket 超时'));
      }, 15_000);

      ws.addEventListener('open', handleOpen, { once: true });
      ws.addEventListener('error', handleInitError, { once: true });
      ws.addEventListener('close', handleInitClose, { once: true });

      ws.addEventListener('message', event => {
        this.handleMessage(String(event.data ?? ''));
      });

      ws.addEventListener('close', () => {
        for (const call of this.pending.values()) {
          call.reject(new Error('CDP connection closed'));
        }
        this.pending.clear();
        if (!this.disposed) {
          this.callbacks.onStateChange?.('closed');
        }
      });

      ws.addEventListener('error', () => {
        if (!this.disposed) {
          this.callbacks.onStateChange?.('error', 'CDP 实时通道连接异常');
        }
      });
    });

    if (this.disposed) return;

    await this.send('Page.enable');
    await this.applyViewportAndScreencast();

    if (
      options.initialUrl &&
      options.initialUrl !== options.currentTargetUrl &&
      !this.disposed
    ) {
      await this.navigate(options.initialUrl);
    }

    if (!this.disposed) {
      this.callbacks.onStateChange?.('connected');
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === 'object') {
        const errMsg = String((msg.error as Record<string, unknown>).message ?? 'CDP error');
        entry.reject(new Error(errMsg));
      } else {
        entry.resolve((msg.result as Record<string, unknown>) ?? {});
      }
      return;
    }

    const method = msg.method;
    const params = (msg.params as Record<string, unknown>) ?? {};

    if (method === 'Page.screencastFrame') {
      const sessionId = Number(params.sessionId ?? 0);
      const data = String(params.data ?? '');
      const metadata = (params.metadata as ScreencastFrameMetadata) ?? {
        deviceWidth: this.viewport.width,
        deviceHeight: this.viewport.height,
      };
      // Acknowledge immediately so Chromium keeps streaming frames smoothly.
      void this.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (data) {
        this.callbacks.onFrame({ data, metadata, sessionId });
      }
      return;
    }

    if (method === 'Page.frameNavigated') {
      const frame = params.frame as Record<string, unknown> | undefined;
      if (frame && !frame.parentId && typeof frame.url === 'string' && frame.url) {
        this.callbacks.onUrlChanged?.(frame.url);
      }
      return;
    }

    if (method === 'Page.navigatedWithinDocument') {
      if (typeof params.url === 'string' && params.url) {
        this.callbacks.onUrlChanged?.(params.url);
      }
    }
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP WebSocket is not open'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async applyViewportAndScreencast(): Promise<void> {
    const { width, height, dpr } = this.viewport;
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: dpr,
      mobile: false,
    }).catch(() => {});
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 82,
      maxWidth: Math.round(width * dpr),
      maxHeight: Math.round(height * dpr),
      everyNthFrame: 1,
    });
  }

  async resize(width: number, height: number, dpr = 1): Promise<void> {
    const nextW = Math.max(320, Math.round(width));
    const nextH = Math.max(240, Math.round(height));
    const nextDpr = Math.min(2, Math.max(1, dpr));
    if (
      Math.abs(nextW - this.viewport.width) < 4 &&
      Math.abs(nextH - this.viewport.height) < 4 &&
      nextDpr === this.viewport.dpr
    ) {
      return;
    }
    this.viewport = { width: nextW, height: nextH, dpr: nextDpr };
    if (this.ws?.readyState === WebSocket.OPEN) {
      await this.applyViewportAndScreencast().catch(() => {});
    }
  }

  async navigate(url: string): Promise<void> {
    await this.send('Page.navigate', { url });
  }

  async reload(): Promise<void> {
    await this.send('Page.reload', { ignoreCache: false });
  }

  async goBack(): Promise<void> {
    const history = await this.send('Page.getNavigationHistory');
    const idx = Number(history.currentIndex ?? 0);
    const entries = (history.entries as Array<{ id: number }>) ?? [];
    if (idx > 0 && entries[idx - 1]) {
      await this.send('Page.navigateToHistoryEntry', { entryId: entries[idx - 1].id });
    }
  }

  async goForward(): Promise<void> {
    const history = await this.send('Page.getNavigationHistory');
    const idx = Number(history.currentIndex ?? 0);
    const entries = (history.entries as Array<{ id: number }>) ?? [];
    if (idx + 1 < entries.length && entries[idx + 1]) {
      await this.send('Page.navigateToHistoryEntry', { entryId: entries[idx + 1].id });
    }
  }

  dispatchMouseEvent(params: {
    type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
    x: number;
    y: number;
    button?: 'none' | 'left' | 'middle' | 'right';
    buttons?: number;
    clickCount?: number;
    modifiers?: number;
    deltaX?: number;
    deltaY?: number;
  }): void {
    void this.send('Input.dispatchMouseEvent', params).catch(() => {});
  }

  insertText(text: string): void {
    if (!text) return;
    void this.send('Input.insertText', { text }).catch(() => {});
  }

  dispatchKey(key: string, modifiers = 0): void {
    const special = SPECIAL_KEY_CODES[key];
    if (special) {
      void this.send('Input.dispatchKeyEvent', {
        type: special.text ? 'keyDown' : 'rawKeyDown',
        key,
        code: special.code,
        windowsVirtualKeyCode: special.keyCode,
        nativeVirtualKeyCode: special.keyCode,
        text: special.text,
        unmodifiedText: special.text,
        modifiers,
      }).catch(() => {});
      void this.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        code: special.code,
        windowsVirtualKeyCode: special.keyCode,
        nativeVirtualKeyCode: special.keyCode,
        modifiers,
      }).catch(() => {});
      return;
    }

    if (key.length === 1) {
      const upper = key.toUpperCase();
      const vk = upper.charCodeAt(0);
      void this.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }).catch(() => {});
      void this.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key,
        windowsVirtualKeyCode: vk,
        nativeVirtualKeyCode: vk,
        modifiers,
      }).catch(() => {});
    }
  }

  getViewport(): { width: number; height: number } {
    return { width: this.viewport.width, height: this.viewport.height };
  }

  dispose(): void {
    this.disposed = true;
    const ws = this.ws;
    this.ws = null;
    for (const call of this.pending.values()) {
      call.reject(new Error('CDP client disposed'));
    }
    this.pending.clear();
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ id: this.nextId++, method: 'Page.stopScreencast', params: {} }));
      } catch {
        // Ignore teardown send failures
      }
      ws.close();
    } else if (ws && ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }
}
