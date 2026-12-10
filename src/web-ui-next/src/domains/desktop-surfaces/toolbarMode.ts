import {
  createElectronToolbarPort,
  type ToolbarBounds,
  type ToolbarWindowPort,
} from '@/daemon-sdk/domains/desktop-surfaces/toolbar';

export type { ToolbarWindowPort } from '@/daemon-sdk/domains/desktop-surfaces/toolbar';

type FloatingMode = 'expanded' | 'compact';
type Intent = 'enter' | FloatingMode | 'normal';

export interface ToolbarModeSnapshot {
  /** recovery: native restoration is incomplete; exit() retries the original restore point. */
  readonly mode: 'normal' | FloatingMode | 'recovery';
  readonly available: boolean;
  readonly busy: boolean;
  readonly error: string | null;
}

const sizes = {
  expanded: { width: 480, height: 680, minWidth: 400, minHeight: 500 },
  compact: { width: 700, height: 140, minWidth: 400, minHeight: 100 },
} as const;

// The main BrowserWindow constructor sets these; preload has no minimum-size
// or skip-taskbar getter. Leave its resizability, decorations and title style alone.
const MAIN_MINIMUM = { width: 800, height: 600 };

function placement(mode: FloatingMode, area: ToolbarBounds, anchor?: ToolbarBounds) {
  const size = sizes[mode];
  function axis(origin: number, length: number, preferred: number, edge?: number) {
    const margin = length > 40 ? 20 : 0;
    const span = Math.min(preferred, length - margin * 2);
    const end = origin + length - margin;
    return { span, start: Math.max(origin + margin, Math.min(edge ?? end, end) - span) };
  }
  const x = axis(area.x, area.width, size.width, anchor && anchor.x + anchor.width);
  const y = axis(area.y, area.height, size.height, anchor && anchor.y + anchor.height);
  return {
    bounds: { x: x.start, y: y.start, width: x.span, height: y.span },
    minimum: { width: Math.min(size.minWidth, x.span), height: Math.min(size.minHeight, y.span) },
  };
}

async function unmaximize(port: ToolbarWindowPort) {
  await port.setMaximized(false);
  const normal = await port.getGeometry();
  // getGeometry is getBounds(), NOT getNormalBounds(). Never use a still
  // maximized rect as the future unmaximized size, even on a delayed WM reply.
  if (normal.maximized) throw new Error('窗口尚未退出最大化');
  return normal;
}

interface RestorePoint {
  /** Non-null only once we know the normal rect and are about to change layout. */
  bounds: ToolbarBounds | null;
  maximize: boolean;
  alwaysOnTop: boolean;
  /** Once release was attempted its ACK is ambiguous. Retry only the release. */
  releaseOnly: boolean;
}

const occupied = new WeakSet<ToolbarWindowPort>();
const superseded = Symbol('toolbar exit requested');
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * One controller for the shell's shared composer surface, not one per session.
 * Commands serialize. Identical pending intents share a receipt; exit invalidates
 * older float intents and waits for any already-issued native write before undo.
 * A false receipt means unsupported, superseded or failed (see snapshot.error).
 */
export class ToolbarModeController {
  private state: ToolbarModeSnapshot;
  private readonly listeners = new Set<() => void>();
  private saved: RestorePoint | null = null;
  private pending: { intent: Intent; done: Promise<boolean> } | null = null;
  private generation = 0;
  private disposed = false;

  constructor(private readonly port: ToolbarWindowPort | null = createElectronToolbarPort()) {
    this.state = { mode: 'normal', available: !!port, busy: false, error: null };
  }

  get hasInsetTitleBar(): boolean { return this.port?.hasInsetTitleBar ?? false; }
  readonly getSnapshot = () => this.state;
  readonly listen = (listener: () => void): (() => void) => {
    if (!this.disposed) this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  enter(): Promise<boolean> { return this.enqueue('enter'); }
  setExpanded(expanded: boolean): Promise<boolean> { return this.enqueue(expanded ? 'expanded' : 'compact'); }
  exit(): Promise<boolean> { return this.enqueue('normal'); }

  /** Terminal for new activations; exit/dispose can still retry a failed teardown. */
  dispose(): Promise<boolean> {
    this.disposed = true;
    this.update({ available: false });
    this.listeners.clear();
    return this.exit();
  }

  private update(change: Partial<ToolbarModeSnapshot>) {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  private enqueue(intent: Intent): Promise<boolean> {
    if (intent !== 'normal' && (this.disposed || !this.port)) return Promise.resolve(false);
    if (this.pending?.intent === intent) return this.pending.done;
    if (!this.pending && !this.saved && intent === 'normal') return Promise.resolve(true);
    if (intent === 'normal') this.generation++;
    const generation = this.generation;
    const done: Promise<boolean> = (this.pending?.done ?? Promise.resolve(true))
      .then(() => this.run(intent, generation))
      .finally(() => {
        if (this.pending?.done === done) {
          this.pending = null;
          this.update({ busy: false });
        }
      });
    this.pending = { intent, done };
    this.update({ busy: true });
    return done;
  }

  private async run(intent: Intent, generation: number): Promise<boolean> {
    const port = this.port;
    if (!port) return intent === 'normal';
    const check = () => { if (generation !== this.generation) throw superseded; };
    try {
      if (intent === 'normal') {
        await this.restore(port);
        this.update({ mode: 'normal', error: null });
        return true;
      }
      check();
      if (this.state.mode === 'recovery') return false;
      const entering = this.state.mode === 'normal';
      if (intent === 'enter' ? !entering : intent === this.state.mode) return true;
      if (entering && intent !== 'enter') return false;

      const mode = intent === 'enter' ? 'expanded' : intent;
      this.update({ error: null });
      await this.float(port, mode, entering, check);
      check();
      this.update({ mode });
      return true;
    } catch (error) {
      if (error === superseded) return false; // the queued exit owns restoration
      let detail = message(error);
      if (intent !== 'normal' && this.saved) {
        try {
          await this.restore(port);
        } catch (rollbackError) {
          detail += `；还原失败：${message(rollbackError)}`;
        }
      }
      this.update({ mode: this.saved ? 'recovery' : 'normal', error: detail });
      return false;
    }
  }

  private async float(port: ToolbarWindowPort, mode: FloatingMode, entering: boolean, check: () => void) {
    if (entering) {
      if (occupied.has(port)) throw new Error('主窗口正被另一个工具条使用');
      occupied.add(port);
      try {
        const [fullscreen, alwaysOnTop] = await Promise.all([port.isFullscreen(), port.isAlwaysOnTop()]);
        check();
        if (fullscreen) throw new Error('请先退出全屏，再打开悬浮工具条');
        this.saved = { bounds: null, maximize: false, alwaysOnTop, releaseOnly: false };
        await port.setTransientGeometry(true); // before unmaximize, minimum size or chrome
      } finally {
        if (!this.saved) occupied.delete(port);
      }
    }
    check();
    let geometry = await port.getGeometry();
    check();
    if (geometry.maximized) {
      if (entering && this.saved) this.saved.maximize = true; // record BEFORE a possibly lost ACK
      geometry = await unmaximize(port);
      check();
    }
    const area = await port.getWorkArea();
    check();
    const target = placement(mode, area, entering ? undefined : geometry.bounds);
    if (entering && this.saved) this.saved.bounds = geometry.bounds;
    await port.setMinSize(target.minimum);
    check();
    await port.setBounds(target.bounds);
    check();
    if (entering) {
      await port.setAlwaysOnTop(true);
      check();
      await port.setSkipTaskbar(true);
      check();
      await port.focus();
    }
  }

  private async restore(port: ToolbarWindowPort) {
    const saved = this.saved;
    if (!saved) return;
    if (!saved.releaseOnly) {
      if (saved.bounds) {
        if ((await port.getGeometry()).maximized) await unmaximize(port);
        await port.setMinSize(null);
        await port.setBounds(saved.bounds);
        await port.setMinSize(MAIN_MINIMUM);
        await port.setSkipTaskbar(false);
        await port.setAlwaysOnTop(saved.alwaysOnTop);
        const actual = await port.getGeometry();
        if (actual.maximized || (['x', 'y', 'width', 'height'] as const)
          .some(key => Math.abs(actual.bounds[key] - saved.bounds![key]) > 1)) {
          throw new Error('主窗口未恢复到原来的位置和大小');
        }
      }
      if (saved.maximize) {
        await port.setMaximized(true);
        if (!(await port.getGeometry()).maximized) throw new Error('主窗口尚未恢复最大化');
      }
      if (saved.bounds || saved.maximize) await port.focus();
      saved.releaseOnly = true;
    }
    // Never clear this in finally: a compact/partial rect must not become
    // flint-window-state.json on move, resize, debounce or close.
    await port.setTransientGeometry(false);
    this.saved = null;
    occupied.delete(port);
  }
}
