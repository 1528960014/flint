/* global document, getComputedStyle, DOMMatrixReadOnly */
import assert from 'node:assert/strict';

const url = '/tests/visual/recipe.html';
const ready = async p => {
  await p.getByRole('heading', { name: 'Field desk', exact: true }).waitFor();
  // No host or background requests in this document. Keep the cold max-feature
  // import and font loads out of the trusted-input sampling window.
  await p.waitForLoadState('networkidle');
  await p.evaluate(() => document.fonts.ready.then(() => undefined));
};
const normalMotion = async p => {
  // The interruption samples start with motion on, in the runner's fresh page.
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  await ready(p);
  const toggle = p.getByTestId('reduce');
  if (await toggle.isChecked()) await toggle.click();
  await p.getByText('Spring motion', { exact: true }).waitFor();
};
const focusedQuery = p => p.locator('[data-testid="query"]:focus').waitFor();
const rest = (p, selector) => p.waitForFunction(sel => {
  const el = document.querySelector(sel);
  if (!el || !el.getBoundingClientRect().height) return false;
  const style = getComputedStyle(el);
  return Number(style.opacity) === 1 &&
    (style.transform === 'none' || new DOMMatrixReadOnly(style.transform).isIdentity);
}, selector, { timeout: 5000 });

export const recipeScenes = [
  {
    url, id: 'recipe-command', title: 'Arc fixture · Home and command reversal', setup: ready,
    steps: 'Pin → unpin → repin the Home brief without waiting for the spring. Open Find, Esc, reopen from its trigger, then type a filter.',
    async drive(p) {
      await p.getByTestId('pin').click();
      await p.keyboard.press('Enter');
      await p.keyboard.press('Enter');
      await p.locator('[data-testid="pin"][aria-pressed="true"]').waitFor();
      await p.getByTestId('brief').filter({ hasText: 'Three field notes are ready to read.' }).waitFor();

      await p.getByTestId('commands').click();
      await focusedQuery(p);
      await p.keyboard.press('Escape');
      await p.locator('[data-testid="commands"]:focus').waitFor();
      await p.keyboard.press('Enter');
      await focusedQuery(p);
      await p.keyboard.type('relay');
      const popup = p.getByRole('dialog', { name: 'Find a note' });
      await popup.locator('[data-command-id="relay"]').waitFor();
      assert.deepEqual(await popup.locator('[data-command-id]:visible').allTextContents(), ['Relay log']);
      assert.equal(await p.getByTestId('query').inputValue(), 'relay');
      await rest(p, '[role="dialog"]');
    },
  }, {
    url, id: 'recipe-layout', title: 'Arc fixture · Pill, reorder and shared cover', setup: ready,
    steps: 'Select Latest, then arrow left and select Title. Verify pill and row positions. Read Relay log → return its cover → open Pocket atlas.',
    async drive(p) {
      await p.locator('[data-order="Latest"]').click();
      await p.keyboard.press('ArrowLeft');
      await p.keyboard.press('Space');
      await p.locator('[data-order="Title"][aria-pressed="true"]:focus').waitFor();
      await p.waitForFunction(() => {
        const tab = document.querySelector('[data-order="Title"]');
        const pill = tab?.querySelector('[data-testid="pill"]')?.getBoundingClientRect();
        const bounds = tab?.getBoundingClientRect();
        return pill?.width > 0 && Math.abs(pill.left - bounds.left) < 2 && Math.abs(pill.right - bounds.right) < 2;
      });
      // The source order and the projected on-screen order must agree.
      assert.deepEqual(await p.locator('[data-note]').evaluateAll(rows => rows.map(row => row.dataset.note)),
        ['atlas', 'relay', 'tide']);
      await p.waitForFunction(() => {
        const rows = [...document.querySelectorAll('[data-note]')].map(row => row.getBoundingClientRect());
        return rows.every((row, i) => row.height > 0 && (!i || row.top >= rows[i - 1].bottom));
      });

      const reader = p.getByRole('complementary', { name: 'Reader' });
      await p.getByRole('button', { name: 'Read Relay log' }).click();
      await reader.locator('[data-cover="relay"]').waitFor();
      await reader.getByRole('button', { name: 'Return cover' }).click();
      await p.locator('[data-note="relay"] button:focus').waitFor();
      await p.locator('[data-note="relay"] [data-cover="relay"]').waitFor();
      await p.getByRole('button', { name: 'Read Pocket atlas' }).click();
      await reader.getByRole('heading', { name: 'Pocket atlas' }).waitFor();
      await rest(p, '#recipe-reader [data-cover="atlas"]');
      assert.equal(await p.locator('[data-cover="atlas"]').count(), 1, 'one cover, now in the reader');
    },
  }, {
    url, id: 'recipe-press', title: 'Arc fixture · Held press and system reduce', setup: normalMotion,
    steps: 'Hold the pin button until its face compresses. Enable system reduce before mouse-up and verify the face returns to its resting width while still held.',
    async drive(p) {
      const pin = p.getByTestId('pin');
      await pin.hover();
      const bounds = await pin.boundingBox();
      const face = pin.locator('[data-slot="press-scale-face"]');
      const target = await face.elementHandle();
      assert.ok(target, 'the held pin face is mounted');
      const { width } = await face.boundingBox();
      await p.mouse.down();
      try {
        await p.waitForFunction(({ target, width }) => target.isConnected && target.getBoundingClientRect().width < width - 0.5,
          { target, width }, { timeout: 5000 });
        assert.deepEqual(await pin.boundingBox(), bounds, 'pressed feedback must not shrink the hit or focus target');
        await p.emulateMedia({ reducedMotion: 'reduce' });
        await p.getByText('Static motion', { exact: true }).waitFor();
        await p.waitForFunction(({ target, width }) => target.isConnected && Math.abs(target.getBoundingClientRect().width - width) < 0.1,
          { target, width }, { timeout: 5000 });
      } finally {
        await p.mouse.up();
        await target.dispose();
      }
      // Reduce cancels the visual press, not the native click on release.
      await p.getByTestId('brief').getByText('Pinned', { exact: true }).waitFor();
      assert.equal(await pin.getAttribute('aria-pressed'), 'true');
    },
  }, {
    url, id: 'recipe-reduce', title: 'Arc fixture · Interrupt a reveal with app reduce', setup: normalMotion,
    steps: 'Open the Home brief from the keyboard. Click the app switch during its reveal, verify the visible static endpoint, then execute a filtered note command under reduce.',
    async drive(p) {
      const toggle = p.getByTestId('reduce');
      // Park the pointer first: no actionability/stability wait on an animating target.
      await toggle.hover();
      const moving = p.waitForFunction(() => {
        const el = document.querySelector('[data-testid="brief"]');
        if (!el || !document.querySelector('[data-testid="pin"][aria-pressed="true"]')) return false;
        const opacity = Number(getComputedStyle(el).opacity);
        return el.getBoundingClientRect().height > 0 && opacity > 0 && opacity < 1;
      }, undefined, { timeout: 5000 });
      await Promise.all([moving, p.getByTestId('pin').press('Enter')]);
      await p.mouse.down(); await p.mouse.up();
      await p.locator('[data-testid="reduce"][aria-checked="true"]').waitFor();
      await p.getByText('Static motion', { exact: true }).waitFor();
      await rest(p, '[data-testid="brief"]');
      await p.getByTestId('commands').click();
      await focusedQuery(p);
      await p.keyboard.type('tide');
      await p.locator('[data-command-id="tide"]').waitFor();
      await p.keyboard.press('Enter');
      await p.getByRole('dialog').waitFor({ state: 'hidden' });
      await p.getByRole('complementary', { name: 'Reader' }).getByRole('heading', { name: 'Tide tables' }).waitFor();
      await rest(p, '#recipe-reader [data-cover="tide"]');
    },
  },
];
