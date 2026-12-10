import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { BrowserWindow } from 'electron';
import { openPassiveDesktopCard } from './passiveDesktopCard.ts';
import type { OpenAuxiliaryWindowPayload } from './protocol.ts';

const options: OpenAuxiliaryWindowPayload = {
  label: 'desktop-card-notes', kind: 'desktop-card', title: 'Notes',
  width: 320.6, height: 60, x: -10.6, y: 5.9, alwaysOnTop: false,
};

class Card extends EventEmitter {
  visible = false;
  minimized = false;
  destroyed = false;
  focusable = true;

  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  isDestroyed() { return this.destroyed; }
  setTitle = mock.fn();
  setContentSize = mock.fn();
  setPosition = mock.fn();
  setAlwaysOnTop = mock.fn();
  setFocusable(value: boolean) {
    assert.ok(!this.destroyed, 'must not touch a destroyed native window');
    this.focusable = value;
  }
  restore() { assert.fail('background update restored the card'); }
  focus() { assert.fail('background update activated the card'); }
  showInactive() {
    this.visible = true;
    this.emit('show');
  }
  show() {
    this.visible = true;
    this.emit('show');
    if (this.focusable) this.focus();
  }
}

function managerFor(card: Card, registered = true) {
  return {
    getWindowByLabel: (label: string) =>
      registered && label === options.label ? card as unknown as BrowserWindow : null,
    openAuxiliaryWindow: mock.fn((payload: OpenAuxiliaryWindowPayload) => {
      assert.ok(!registered, 'must not reopen an existing card');
      registered = true;
      return {
        label: payload.label, kind: 'desktop-card' as const, title: payload.title ?? '',
        visible: false, focused: false, alwaysOnTop: false,
      };
    }),
  };
}

test('updates a visible card in place without revealing or focusing it', () => {
  const card = new Card();
  card.visible = true;
  card.once('show', () => assert.fail('visible card was shown again'));
  openPassiveDesktopCard(managerFor(card), options);
  assert.deepEqual(card.setTitle.mock.calls[0].arguments, ['Notes']);
  assert.deepEqual(card.setContentSize.mock.calls[0].arguments, [321, 80]);
  assert.deepEqual(card.setPosition.mock.calls[0].arguments, [-11, 6]);
  assert.deepEqual(card.setAlwaysOnTop.mock.calls[0].arguments, [false, 'normal']);
});

test('reveals a hidden card inactively but leaves a minimized card alone', () => {
  const card = new Card();
  const manager = managerFor(card);
  card.minimized = true;
  openPassiveDesktopCard(manager, options);
  assert.equal(card.visible, false);
  card.minimized = false;
  openPassiveDesktopCard(manager, options);
  assert.equal(card.visible, true);
  assert.equal(card.focusable, true);
});

for (const trigger of ['ready-to-show', 'fallback']) {
  test(`manager's ${trigger} reveal cannot activate a new card`, async () => {
    const card = new Card();
    const manager = managerFor(card, false);
    openPassiveDesktopCard(manager, { ...options, focus: true });
    assert.deepEqual(manager.openAuxiliaryWindow.mock.calls[0].arguments, [{ ...options, focus: false }]);

    // Changes can arrive before either manager reveal path runs.
    openPassiveDesktopCard(manager, { ...options, title: 'Updated' });
    assert.deepEqual(card.setTitle.mock.calls[0].arguments, ['Updated']);
    await nextTurn();
    assert.equal(card.visible, false);

    if (trigger === 'ready-to-show') card.emit('ready-to-show');
    card.show(); // The fallback calls the same native method without a ready event.
    assert.equal(card.focusable, false);
    await nextTurn();
    assert.equal(card.focusable, true);
  });
}

test('closing during first reveal does not touch the destroyed card next turn', async () => {
  const card = new Card();
  openPassiveDesktopCard(managerFor(card, false), options);
  card.show();
  card.destroyed = true;
  await nextTurn();
});
