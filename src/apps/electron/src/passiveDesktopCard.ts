import type { BrowserWindow } from 'electron';
import type { OpenAuxiliaryWindowPayload } from './protocol.ts';
import type { FlintWindowManager } from './windows.ts';

// A second change during initial load must not reveal the card ahead of the manager.
const awaitingFirstShow = new WeakSet<BrowserWindow>();

export function openPassiveDesktopCard(
  windows: Pick<FlintWindowManager, 'getWindowByLabel' | 'openAuxiliaryWindow'>,
  options: OpenAuxiliaryWindowPayload,
): void {
  const label = options.label.trim();
  const existing = windows.getWindowByLabel(label);
  if (existing) {
    const { title, width, height, x, y, alwaysOnTop } = options;
    if (title !== undefined) existing.setTitle(title);
    if (width !== undefined && height !== undefined) {
      existing.setContentSize(Math.max(120, Math.round(width)), Math.max(80, Math.round(height)));
    }
    if (x !== undefined && y !== undefined) existing.setPosition(Math.round(x), Math.round(y));
    if (alwaysOnTop !== undefined) {
      existing.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'floating' : 'normal');
    }
    if (!awaitingFirstShow.has(existing) && !existing.isMinimized() && !existing.isVisible()) {
      existing.showInactive();
    }
    return;
  }

  // Desktop cards are registered synchronously, hidden. Both ready and fallback
  // call show(), which can activate even when the manager skips its explicit focus().
  windows.openAuxiliaryWindow({ ...options, focus: false });
  const card = windows.getWindowByLabel(label);
  if (!card) return;
  awaitingFirstShow.add(card);
  card.setFocusable(false);
  card.once('show', () => {
    awaitingFirstShow.delete(card);
    setImmediate(() => {
      if (!card.isDestroyed()) card.setFocusable(true);
    });
  });
}
