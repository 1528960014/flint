import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket as NodeWebSocket } from 'ws';
import type { StoredVisualSkin } from './types';

/** Hosted Linux CI does not provide Chromium's user-namespace sandbox. */
export function browserFixtureFlags(platform = process.platform, environment: { CI?: string } = process.env): string[] {
  return platform === 'linux' && environment.CI === 'true' ? ['--no-sandbox'] : [];
}

/**
 * Budget for one headless Chromium launch. A cold start on a loaded hosted
 * runner (the full web UI suite runs in parallel) can exceed 20 s by itself.
 */
export const BROWSER_FIXTURE_LAUNCH_TIMEOUT_MS = 60_000;

/** Budget for a test that launches the browser fixture and reads its output. */
export const BROWSER_FIXTURE_TEST_TIMEOUT_MS = 90_000;

/** Chromium subprocesses can still flush their profile after the launcher exits. */
export async function cleanupBrowserFixture(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** Node Blob URLs cannot cross into the independent Chromium fixture document. */
export function rehostSkinImages(css: string, skin: StoredVisualSkin | null): string {
  if (!skin) return css;
  const assets = Object.values(skin.assets);
  const mappings = [...css.matchAll(/--openbitfun-skin-asset-(\d+):\s*url\(["']?(blob:[^)"']+)["']?\)/g)];
  for (const [, index, url] of mappings) css = css.split(url).join(assets[Number(index)].dataUrl);
  return css;
}

export interface BrowserFixtureOptions {
  width?: number;
  height?: number;
  touch?: boolean;
  pointer?: number;
  hover?: number;
  hideScrollbars?: boolean;
  screenshot?: boolean;
  /** Time allowed for page scripts and iframe layout after the load event. */
  settleMs?: number;
}

export interface BrowserFixtureOutput {
  /** `textContent` of the fixture's `#result` element. */
  text: string;
  /** PNG bytes from `Page.captureScreenshot` when requested. */
  screenshot?: Buffer;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function availablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function browserTarget(port: number): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{
        type?: string;
        webSocketDebuggerUrl?: string;
      }>;
      const page = targets.find(target => target.type === 'page' && target.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch {
      // The browser has not opened its debugging endpoint yet.
    }
    await delay(50);
  }
  throw new Error(`Browser fixture did not expose a page target on port ${port}`);
}

interface CdpEvent {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
}

class CdpConnection {
  private nextId = 1;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private readonly events = new Map<string, Set<(params: unknown) => void>>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data)) as CdpEvent;
      if (message.id !== undefined) {
        const waiter = this.pending.get(message.id);
        if (!waiter) return;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message ?? 'CDP command failed'));
        else waiter.resolve(message.result);
        return;
      }
      if (message.method) this.events.get(message.method)?.forEach(listener => listener(message.params));
    });
  }

  static async connect(url: string): Promise<CdpConnection> {
    const socket = new NodeWebSocket(url) as unknown as WebSocket;
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error(`Cannot connect to browser fixture at ${url}`)), { once: true });
    });
    return new CdpConnection(socket);
  }

  send<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  once(method: string): Promise<unknown> {
    return new Promise(resolve => {
      const listener = (params: unknown) => {
        this.events.get(method)?.delete(listener);
        resolve(params);
      };
      const listeners = this.events.get(method) ?? new Set();
      listeners.add(listener);
      this.events.set(method, listeners);
    });
  }

  close(): void {
    this.socket.close();
  }
}

/**
 * Chrome on Windows relaunches itself and returns from the launcher before the
 * browser writes `--screenshot` or `--dump-dom` output, so the fixture drives
 * the browser over CDP instead of depending on inherited stdio and exit timing.
 */
export async function runBrowserFixture(
  browser: string,
  file: string,
  options: BrowserFixtureOptions = {},
): Promise<BrowserFixtureOutput> {
  const port = await availablePort();
  // A reused profile directory makes a new Chrome launch attach to an existing
  // browser and silently ignore the requested debugging port.
  const profile = mkdtempSync(join(tmpdir(), 'openbitfun-browser-fixture-'));
  const blinkSettings =
    options.pointer !== undefined && options.hover !== undefined
      ? [
          `--blink-settings=primaryPointerType=${options.pointer},availablePointerTypes=${options.pointer},primaryHoverType=${options.hover},availableHoverTypes=${options.hover}`,
        ]
      : [];
  const launch = spawn(browser, [
    ...browserFixtureFlags(), ...blinkSettings, '--headless=new', '--disable-gpu', '--no-first-run',
    '--disable-background-networking', '--disable-extensions',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  launch.unref();
  let cdp: CdpConnection | undefined;
  try {
    const target = await browserTarget(port);
    cdp = await CdpConnection.connect(target);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    if (options.width && options.height) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: options.width,
        height: options.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
    }
    if (options.hideScrollbars) await cdp.send('Emulation.setScrollbarsHidden', { hidden: true });
    if (options.touch) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const loaded = cdp.once('Page.loadEventFired');
    await cdp.send('Page.navigate', { url: pathToFileURL(file).href });
    await loaded;
    await delay(options.settleMs ?? 100);
    const evaluated = await cdp.send<{ result: { value?: string } }>('Runtime.evaluate', {
      expression: "document.getElementById('result')?.textContent ?? ''",
      returnByValue: true,
    });
    const text = evaluated.result.value ?? '';
    let screenshot: Buffer | undefined;
    if (options.screenshot) {
      const captured = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      screenshot = Buffer.from(captured.data, 'base64');
    }
    return { text, ...(screenshot ? { screenshot } : {}) };
  } finally {
    if (cdp) {
      void cdp.send('Browser.close').catch(() => {});
      await delay(50);
      cdp.close();
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }).catch(() => {});
  }
}
