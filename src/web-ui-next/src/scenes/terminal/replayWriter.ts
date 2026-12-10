import type { XtermTerminalLike } from './types';

// 16 Ki UTF-16 units per paint (~1 Mi ASCII/s at 60Hz). Cursor progress is
// measured in HOST bytes, never inferred from this renderer-side slice size.
const QUANTUM = 16 * 1024;
export class ReplayWriter {
  private available = QUANTUM;
  private last = 0;

  constructor(private readonly terminal: Pick<XtermTerminalLike, 'write'>, private readonly host: HTMLElement) {}

  write(text: string, signal: AbortSignal): Promise<void> {
    const win = this.host.ownerDocument.defaultView!;
    return new Promise((resolve, reject) => {
      let offset = 0, frame: number | undefined, timer: number | undefined, settled = false;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (frame !== undefined) win.cancelAnimationFrame(frame);
        if (timer !== undefined) win.clearTimeout(timer);
        this.host.ownerDocument.removeEventListener('visibilitychange', visibility);
        signal.removeEventListener('abort', abort);
        if (error) reject(error); else resolve();
      };
      const abort = () => finish(signal.reason ?? new DOMException('Disposed', 'AbortError'));
      const refill = () => {
        this.host.ownerDocument.removeEventListener('visibilitychange', visibility);
        frame = timer = undefined; this.available = QUANTUM; this.last = win.performance.now(); pump();
      };
      const visibility = () => {
        if (frame === undefined || !this.host.ownerDocument.hidden) return;
        win.cancelAnimationFrame(frame); frame = undefined;
        timer = win.setTimeout(refill, 0);
      };
      const pump = () => {
        if (settled || signal.aborted) { abort(); return; }
        if (offset >= text.length) { finish(); return; }
        if (win.performance.now() - this.last >= 16) { this.available = QUANTUM; this.last = win.performance.now(); }
        if (this.available <= 0) {
          // A detached PTY must still drain the cursor-backed replay without
          // waiting on a throttled/paused animation timeline.
          if (this.host.isConnected && !this.host.ownerDocument.hidden) {
            frame = win.requestAnimationFrame(refill);
            this.host.ownerDocument.addEventListener('visibilitychange', visibility);
          } else timer = win.setTimeout(refill, 0);
          return;
        }
        let end = Math.min(text.length, offset + this.available);
        // xterm handles split control sequences; don't split a JS surrogate pair.
        const unit = text.charCodeAt(end - 1);
        if (end < text.length && unit >= 0xd800 && unit <= 0xdbff) end++;
        const chunk = text.slice(offset, end);
        this.available -= end - offset; offset = end;
        // Exactly one outstanding parser buffer, even if RPC pages resolve
        // synchronously. The callback acknowledges parsing, not enqueueing.
        try { this.terminal.write(chunk, pump); } catch (err) { finish(err); }
      };
      signal.addEventListener('abort', abort, { once: true }); pump();
    });
  }
}
