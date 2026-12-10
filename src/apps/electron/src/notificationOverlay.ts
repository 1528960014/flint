import { BrowserWindow, Notification, screen, type Rectangle } from 'electron';

const CARD_WIDTH = 354;
const CARD_HEIGHT = 128;
const GUTTER = 12; // Transparent space for the layered shadow.
const GAP = 10;
const MAX_CARDS = 3;
const MOVE_MS = 200;
const WORLD = 1001; // Private to this WebContents; not the page or Electron's preload world.

export function notificationMode(smoke: boolean, isolatedProfile: boolean, env = process.env, argv = process.argv) {
  // Regression and perf use isolated profiles even when the main window is visible.
  if (smoke || isolatedProfile || env.FLINT_ELECTRON_QA_HEADLESS === '1'
    || argv.some(arg => /^--headless(?:=|$)/.test(arg))) return 'silent';
  // Native Wayland compositors, not clients, control top-level window placement.
  if (env.FLINT_ELECTRON_NOTIFICATION_OVERLAY === '0' || env.XDG_SESSION_TYPE === 'wayland'
    || argv.includes('--ozone-platform=wayland')) return 'native';
  return 'overlay';
}

export function notificationLayout(area: Rectangle, count: number) {
  // screen.workArea and BrowserWindow bounds are both in DIPs, including on mixed-DPI displays.
  if (area.width <= 0 || area.height <= 0) throw new Error('No notification work area');
  const edge = Math.min(10, Math.floor(Math.min(area.width, area.height) / 12));
  const bottom = Math.min(52, Math.floor(area.height / 8)); // Also clear transient bottom bars.
  const room = area.height - bottom - edge;
  const capacity = Math.max(1, Math.min(MAX_CARDS, Math.floor((room - 2 * GUTTER + GAP) / (CARD_HEIGHT + GAP))));
  const n = Math.max(1, Math.min(capacity, count));
  const height = Math.min(room, 2 * GUTTER + n * CARD_HEIGHT + (n - 1) * GAP);
  const width = Math.min(CARD_WIDTH + 2 * GUTTER, area.width - 2 * edge);
  return { capacity, bounds: { x: area.x + area.width - edge - width, y: area.y + area.height - bottom - height, width, height } };
}

function readText(value: unknown, limit: number) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function notificationData(id: number, payload: Record<string, unknown> | null) {
  const title = readText(payload?.title, 256) || 'Flint';
  const body = readText(payload?.body, 1200);
  const tag = readText(payload?.tag, 80);
  const summary = title + '\n' + body;
  const tone = /失败|失敗|错误|錯誤|异常|異常|\b(error|fail(?:ed|ure)?|exception)\b/i.test(summary) ? 'alert'
    : /提醒|注意|警告|等待|\b(reminder|warning|attention|required)\b/i.test(summary) ? 'reminder'
    : /完成|成功|就绪|就緒|\b(done|completed?|success(?:ful)?|ready)\b/i.test(summary) ? 'success' : 'info';
  return { id, title, body, tag, tone };
}
type Notice = ReturnType<typeof notificationData>;
type Action = 'activate' | 'dismiss';

// A static, offline document. No notice strings, script tags, external fonts or app origin.
const page = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Flint</title><style>
:root {
  color-scheme: light dark;
  --surface: #fffefa; --wash: #fff; --ink: #282725; --muted: #605f5b;
  --line: #463e321e; --rim: #ffffffde; --shadow: #33291922; --well: #5346320c;
  --brand: #945b32; --tile: #f4e8d9;
  --info: #6682a0; --success: #4e8971; --reminder: #a6763e; --alert: #ae6461;
}
@media (prefers-color-scheme: dark) {
  :root {
    --surface: #242526; --wash: #303031; --ink: #f5f1ea; --muted: #c5c1bb;
    --line: #fff3; --rim: #ffffff0b; --shadow: #0006; --well: #ffffff0c;
    --brand: #e5b991; --tile: #483c32;
    --info: #91adca; --success: #86bca2; --reminder: #dbb17d; --alert: #dc9993;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; overflow: hidden; background: transparent; font: 13px/1.4 system-ui, sans-serif; user-select: none; }
#stack, #outgoing { position: absolute; inset: ${GUTTER}px; }
#outgoing { pointer-events: none; }
.slot { position: absolute; inset: auto 0 0; height: min(100%, ${CARD_HEIGHT}px); transition: transform ${MOVE_MS}ms cubic-bezier(.2,.75,.25,1); }
#stack > :nth-last-child(2) { transform: translateY(calc(-100% - ${GAP}px)); }
#stack > :nth-last-child(3) { transform: translateY(calc(-200% - ${2 * GAP}px)); }
.card {
  --tone: var(--info); position: relative; height: 100%; padding: 12px 16px; overflow: hidden;
  color: var(--ink); border: 1px solid var(--line); border-radius: 16px; cursor: pointer;
  background: linear-gradient(115deg, var(--wash), var(--surface) 72%);
  box-shadow: inset 0 1px var(--rim), 0 4px 10px -2px var(--shadow), 0 1px 3px var(--shadow);
  animation: arrive 210ms cubic-bezier(.18,.75,.25,1) both;
}
.success { --tone: var(--success); } .reminder { --tone: var(--reminder); } .alert { --tone: var(--alert); }
header { display: flex; gap: 7px; align-items: center; height: 22px; }
.mark { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 7px; background: var(--tile); flex: none; }
.mark::after { content: ''; width: 12px; height: 15px; background: var(--brand); clip-path: polygon(59% 0,98% 39%,69% 42%,81% 62%,23% 100%,33% 65%,4% 62%); }
.brand { font-size: 11px; font-weight: 700; letter-spacing: .09em; }
.dot { width: 6px; height: 6px; border-radius: 50%; background: var(--tone); flex: none; }
.tag, h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tag { color: var(--muted); font-size: 11px; }
button { margin-left: auto; flex: none; border: none; border-radius: 7px; width: 24px; height: 24px; padding: 0; background: transparent; color: var(--muted); font: 18px/1 system-ui; cursor: pointer; }
button:hover { background: var(--well); color: var(--ink); }
h1 { margin: 9px 0 3px; font-size: 15px; font-weight: 650; line-height: 21px; }
p { margin: 0; font-size: 13px; line-height: 19px; color: var(--muted); overflow: hidden; overflow-wrap: anywhere; white-space: pre-line; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.meter { position: absolute; inset: auto 0 0; height: 2px; background: var(--tone); opacity: .78; transform-origin: left; animation: drain 5600ms linear forwards; }
.card:hover .meter { animation-play-state: paused; }
.leaving { pointer-events: none; animation: depart 145ms ease-in both; }
@keyframes drain { to { transform: scaleX(0); } }
@keyframes arrive { from { transform: translateX(24px); opacity: 0; } to { transform: none; opacity: 1; } }
@keyframes depart { to { transform: translateX(16px); opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .slot { transition: none; } .card { animation-duration: 1ms; } }
</style></head><body><main id="stack" aria-live="polite"></main><div id="outgoing" aria-hidden="true"></div></body></html>`;

// Serialized into WORLD. Keep this function self-contained: the only result the host
// awaits is this particular card's action. No RPC, navigation, renderer preload or polling.
function presentCard(notice: Notice): Promise<Action> {
  const el = (name: string, cls: string, text?: string) => {
    const node = document.createElement(name);
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const slot = el('div', 'slot');
  slot.id = 'notice-' + notice.id;
  const card = el('article', 'card ' + notice.tone);
  const header = el('header', '');
  const close = el('button', 'close', '×');
  close.setAttribute('aria-label', 'Close');
  header.append(el('span', 'mark'), el('span', 'brand', 'Flint'), el('span', 'dot'), el('span', 'tag', notice.tag), close);
  const title = el('h1', '', notice.title);
  const body = el('p', '', notice.body);
  title.dir = body.dir = 'auto';
  const meter = el('div', 'meter');
  card.append(header, title, body, meter);
  slot.append(card);

  return new Promise(resolve => {
    let action: Action | undefined;
    const leave = (next: Action) => {
      if (action) return;
      action = next;
      card.classList.add('leaving');
    };
    card.onclick = event => leave(close.contains(event.target as Node) ? 'dismiss' : 'activate');
    card.oncontextmenu = event => { event.preventDefault(); leave('dismiss'); };
    // One clock for both the visible progress and expiry, paused by CSS :hover.
    card.onanimationend = event => {
      if (event.target === meter && event.animationName === 'drain') leave('dismiss');
      if (event.target === card && event.animationName === 'depart' && action) {
        slot.remove();
        resolve(action);
      }
    };
    slot.addEventListener('retire', () => {
      // At capacity, keep at most one outgoing (inert) card for the short crossfade.
      slot.style.transform = getComputedStyle(slot).transform;
      document.getElementById('outgoing')!.replaceChildren(slot);
      leave('dismiss');
      resolve('dismiss');
    }, { once: true });
    document.getElementById('stack')!.append(slot);
  });
}

interface OverlayOptions {
  mode: ReturnType<typeof notificationMode>;
  activate: () => void;
}

export class NotificationOverlay {
  private readonly options: OverlayOptions;
  private entries: { notice: Notice; mounted: boolean }[] = [];
  private serial = 0;
  private win: BrowserWindow | null = null;
  private ready = false;
  private disposed = false;
  private shrinkTimer?: NodeJS.Timeout;
  private loadTimer?: NodeJS.Timeout;

  constructor(options: OverlayOptions) { this.options = options; }

  show(payload: Record<string, unknown> | null): void {
    if (this.disposed || this.options.mode === 'silent') return;
    const notice = notificationData(++this.serial, payload);
    if (this.options.mode === 'native') return this.native(notice);
    this.entries.push({ notice, mounted: false });
    this.refresh();
  }

  private native({ title, body }: Notice): void {
    try {
      if (!Notification.isSupported()) return;
      const toast = new Notification({ title, ...(body ? { body } : {}) });
      toast.once('click', () => { if (!this.disposed) this.options.activate(); });
      toast.show();
    } catch {
      console.warn('[flint:notification] Native notification unavailable');
    }
  }

  private open(bounds: Rectangle): BrowserWindow {
    const win = new BrowserWindow({
      ...bounds, show: false, frame: false, transparent: true, backgroundColor: '#00000000',
      alwaysOnTop: true, focusable: false, skipTaskbar: true, resizable: false, hasShadow: false,
      acceptFirstMouse: true, fullscreenable: false, autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, devTools: false, partition: 'flint-notifications' },
    });
    this.win = win;
    const failed = () => this.fail(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.once('render-process-gone', failed);
    win.once('unresponsive', failed);
    win.once('closed', failed);
    screen.on('display-metrics-changed', this.refresh);
    screen.on('display-added', this.refresh);
    screen.on('display-removed', this.refresh);
    this.loadTimer = setTimeout(failed, 5000);
    this.loadTimer.unref();
    void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page)).then(() => {
      if (this.win !== win) return;
      clearTimeout(this.loadTimer);
      this.ready = true;
      this.refresh();
    }, failed);
    return win;
  }

  private refresh = (): void => {
    if (this.entries.length === 0) return;
    try {
      const { bounds, capacity } = notificationLayout(screen.getPrimaryDisplay().workArea, this.entries.length);
      const win = this.win ?? this.open(bounds);
      const run = (code: string) => win.webContents.executeJavaScriptInIsolatedWorld(WORLD, [{ code }]);
      for (const { notice, mounted } of this.entries.splice(0, Math.max(0, this.entries.length - capacity))) {
        if (mounted) void run(`document.getElementById('notice-${notice.id}')?.dispatchEvent(new Event('retire'))`).catch(() => this.fail(win));
      }
      if (!this.ready) return;
      this.fit(win, bounds);
      for (const entry of this.entries) {
        if (entry.mounted) continue;
        entry.mounted = true;
        // JSON is an argument to a fixed function, never document markup or a script tag.
        const data = JSON.stringify(entry.notice).replace(/</g, '\\u003c');
        void run(`(${presentCard.toString()})(${data})`).then((action: unknown) => {
          if (this.win !== win || !this.entries.includes(entry)) return;
          this.entries.splice(this.entries.indexOf(entry), 1);
          if (this.entries.length) this.refresh(); else this.reset();
          if (action === 'activate') this.options.activate();
        }, () => this.fail(win));
      }
      if (!win.isVisible()) win.showInactive();
    } catch {
      this.fail(this.win);
    }
  };

  private fit(win: BrowserWindow, bounds: Rectangle): void {
    clearTimeout(this.shrinkTimer);
    const old = win.getBounds();
    if (old.x === bounds.x && old.width === bounds.width && old.y + old.height === bounds.y + bounds.height) {
      if (old.height === bounds.height) return;
      if (old.height > bounds.height && win.isVisible()) {
        // Give the remaining cards time to slide down before clipping the top of the stack.
        this.shrinkTimer = setTimeout(() => {
          if (this.win !== win) return;
          try { win.setBounds(bounds); } catch { this.fail(win); }
        }, MOVE_MS);
        this.shrinkTimer.unref();
        return;
      }
    }
    win.setBounds(bounds);
  }

  private fail(win: BrowserWindow | null): void {
    if (this.win !== win || this.disposed) return;
    const remaining = this.entries;
    this.reset();
    for (const { notice } of remaining) this.native(notice);
  }

  private reset(): void {
    const win = this.win;
    this.win = null; // Invalidate pending loads, per-card replies and the closed handler first.
    this.entries = [];
    this.ready = false;
    clearTimeout(this.shrinkTimer);
    clearTimeout(this.loadTimer);
    if (!win) return;
    screen.off('display-metrics-changed', this.refresh);
    screen.off('display-added', this.refresh);
    screen.off('display-removed', this.refresh);
    if (!win.isDestroyed()) win.destroy();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }
}
