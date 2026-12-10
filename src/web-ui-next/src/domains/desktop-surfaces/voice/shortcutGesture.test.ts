import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  beginVoiceShortcutCapture, bindVoiceShortcut, DEFAULT_VOICE_SHORTCUT, type VoiceShortcutOptions,
} from './shortcutGesture';

function bind(options: Partial<VoiceShortcutOptions> = {}) {
  const onToggle = vi.fn(options.onToggle);
  const unbind = bindVoiceShortcut({ shortcut: DEFAULT_VOICE_SHORTCUT, ...options, onToggle });
  onTestFinished(unbind);
  return { onToggle, unbind };
}

function key(type: 'keydown' | 'keyup', code: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, code, ...init });
  document.body.dispatchEvent(event);
  return event;
}

const down = (init?: KeyboardEventInit) => key('keydown', 'ControlRight', { key: 'Control', ctrlKey: true, ...init });
const up = (init?: KeyboardEventInit) => key('keyup', 'ControlRight', { key: 'Control', ...init });

describe('window-local voice shortcut', () => {
  it('starts only on the clean release of right Ctrl, not left Ctrl or an orphan keyup', () => {
    const { onToggle } = bind();
    key('keydown', 'ControlLeft', { ctrlKey: true });
    key('keyup', 'ControlLeft');
    up();
    expect(down().defaultPrevented).toBe(false);
    expect(onToggle).not.toHaveBeenCalled();
    up();
    up();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('leaves Ctrl+C to the editor even when its key events do not bubble to window', () => {
    const { onToggle } = bind();
    down();
    const stop = (event: Event) => event.stopPropagation();
    for (const type of ['keydown', 'keyup'] as const) {
      document.body.addEventListener(type, stop, { once: true });
      expect(key(type, 'KeyC', { key: 'c', ctrlKey: true }).defaultPrevented).toBe(false);
    }
    up();
    expect(onToggle).not.toHaveBeenCalled();
    down(); up();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('ignores repeat-only presses and counts a held modifier as one gesture', () => {
    const { onToggle } = bind();
    down({ repeat: true }); up();
    down(); down({ repeat: true });
    expect(onToggle).not.toHaveBeenCalled();
    up();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('stops an active recorder on keydown without restarting it on repeat or release', () => {
    let active = true;
    const { onToggle } = bind({ isActive: () => active, onToggle: () => { active = !active; } });
    down();
    expect(onToggle).toHaveBeenCalledOnce();
    down({ repeat: true }); up();
    expect(onToggle).toHaveBeenCalledOnce();
    down(); up();
    expect(onToggle).toHaveBeenCalledTimes(2);
  });

  it.each([{ isComposing: true }, { keyCode: 229 }, { key: 'Process' }, { key: 'Dead' }])(
    'rejects IME input on either edge: %j', init => {
      const { onToggle } = bind();
      down(init); up();
      down(); up(init);
      expect(onToggle).not.toHaveBeenCalled();
    },
  );

  it.each(['compositionstart', 'pointerdown', 'blur'])('%s invalidates a pending modifier press', type => {
    const { onToggle } = bind();
    down();
    if (type === 'blur') window.dispatchEvent(new Event(type));
    else document.body.dispatchEvent(new Event(type, { bubbles: true }));
    up();
    expect(onToggle).not.toHaveBeenCalled();
    down(); up();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('never reuses a press across settings capture, including nested capture scopes', () => {
    const { onToggle } = bind();
    down();
    const release = beginVoiceShortcutCapture();
    release();
    up(); // Even a capture that has already closed invalidates the old press.
    expect(onToggle).not.toHaveBeenCalled();

    const outer = beginVoiceShortcutCapture();
    const inner = beginVoiceShortcutCapture();
    onTestFinished(outer);
    onTestFinished(inner);
    outer(); outer(); // Cleanup is idempotent; the inner scope still owns the keys.
    down(); up();
    down(); inner(); up();
    expect(onToggle).not.toHaveBeenCalled();
    down(); up();
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('matches exactly the configured physical chord on keydown and never steals other chords', () => {
    const { onToggle } = bind({ shortcut: 'shift+ctrl+KeyK' });
    const chord = { key: 'л', ctrlKey: true, shiftKey: true };
    expect(key('keydown', 'KeyK', { ctrlKey: true }).defaultPrevented).toBe(false);
    key('keyup', 'KeyK');
    expect(key('keydown', 'KeyK', { ...chord, altKey: true }).defaultPrevented).toBe(false);
    key('keyup', 'KeyK');
    expect(onToggle).not.toHaveBeenCalled();
    expect(key('keydown', 'KeyK', chord).defaultPrevented).toBe(true);
    expect(onToggle).toHaveBeenCalledOnce();
    key('keydown', 'KeyK', { ...chord, repeat: true });
    key('keyup', 'KeyK', chord);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it('respects suppression and key events already claimed by the focused control', () => {
    let suppressed = false;
    const { onToggle } = bind({ isSuppressed: () => suppressed });
    down(); suppressed = true; up();
    down(); suppressed = false; up();
    down();
    document.body.addEventListener('keyup', event => event.preventDefault(), { once: true });
    up();
    expect(onToggle).not.toHaveBeenCalled();
  });

  it('unbinds mid-press without delivering its release or affecting a later binding', () => {
    const old = bind();
    down();
    old.unbind();
    const next = bind();
    old.unbind();
    up();
    expect(next.onToggle).not.toHaveBeenCalled();
    down(); up();
    expect(old.onToggle).not.toHaveBeenCalled();
    expect(next.onToggle).toHaveBeenCalledOnce();
  });
});
