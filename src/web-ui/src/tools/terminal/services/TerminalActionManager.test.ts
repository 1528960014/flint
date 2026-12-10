// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal as XTerm } from '@xterm/xterm';
import { terminalActionManager } from './TerminalActionManager';

function register(id: string, isReadOnly = false) {
  const host = document.createElement('div');
  host.dataset.terminalId = id;
  const input = document.createElement('textarea');
  host.append(input);
  document.body.append(host);

  const terminal = { getSelection: vi.fn(() => id), selectAll: vi.fn() };
  const pasteShortcut = vi.fn(() => true);
  terminalActionManager.register(id, {
    getTerminal: () => terminal as unknown as XTerm, isReadOnly, pasteShortcut,
  });
  return { host, input, terminal, pasteShortcut };
}

function shortcut(target: EventTarget, key: string) {
  const event = new KeyboardEvent('keydown', {
    key, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

describe('terminal keyboard ownership', () => {
  const clipboard = { writeText: vi.fn(), readText: vi.fn() };
  beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard });
    vi.clearAllMocks();
  });
  afterEach(() => {
    terminalActionManager.destroy();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it.each(['input', 'textarea', 'div'])('leaves shortcuts in a focused %s alone despite old terminal selections', tag => {
    const { host, terminal, pasteShortcut } = register('old');
    const editor = document.createElement(tag);
    if (tag === 'div') editor.setAttribute('contenteditable', 'true');
    document.body.append(editor);
    editor.focus();
    const selected = document.createTextNode('old terminal text');
    host.append(selected);
    const range = document.createRange();
    range.selectNodeContents(selected);
    window.getSelection()!.addRange(range);
    expect(document.activeElement).toBe(editor);

    const received = vi.fn();
    editor.addEventListener('keydown', received);
    for (const key of ['c', 'v', 'a']) {
      expect(shortcut(editor, key).defaultPrevented).toBe(false);
    }
    expect(received).toHaveBeenCalledTimes(3);
    expect(pasteShortcut).not.toHaveBeenCalled();
    expect(terminal.selectAll).not.toHaveBeenCalled();
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it('does not infer a keyboard owner from the only xterm with a selection', () => {
    const { pasteShortcut } = register('old');
    expect(shortcut(document.body, 'v').defaultPrevented).toBe(false);
    expect(pasteShortcut).not.toHaveBeenCalled();
  });

  it('routes to the targeted or focused terminal, but not over an explicit outside target', () => {
    const old = register('old');
    const current = register('current');
    current.input.focus();
    const outside = document.createElement('input');
    document.body.append(outside);
    expect(shortcut(outside, 'v').defaultPrevented).toBe(false);

    expect(shortcut(current.input, 'c').defaultPrevented).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith('current');
    expect(shortcut(current.input, 'v').defaultPrevented).toBe(true);
    expect(current.pasteShortcut).toHaveBeenCalledTimes(1);
    expect(old.pasteShortcut).not.toHaveBeenCalled();
    expect(shortcut(window, 'a').defaultPrevented).toBe(true);
    expect(current.terminal.selectAll).toHaveBeenCalledTimes(1);
  });

  it('still allows copy but not paste in read-only terminal output', () => {
    const { input, pasteShortcut } = register('readonly', true);
    input.focus();
    expect(shortcut(input, 'c').defaultPrevented).toBe(true);
    expect(clipboard.writeText).toHaveBeenCalledWith('readonly');
    expect(shortcut(input, 'v').defaultPrevented).toBe(false);
    expect(pasteShortcut).not.toHaveBeenCalled();
  });
});
