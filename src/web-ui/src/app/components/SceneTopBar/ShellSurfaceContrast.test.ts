import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import Color from 'colorjs.io';
import { compile } from 'sass';
import { expect, it } from 'vitest';
import { flintColors } from '@/infrastructure/appearance/builtins/flintColors';
import { skinPackage } from '@/infrastructure/appearance/flint/skinPackage';
import {
  BROWSER_FIXTURE_TEST_TIMEOUT_MS, cleanupBrowserFixture, runBrowserFixture,
} from '@/infrastructure/visual-skin/browser-fixture.test-support';

const browser = process.env.OPENBITFUN_TEST_BROWSER ?? [
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium',
].find(existsSync);

it.skipIf(!browser)('paints AA text on the inbox and browser error surfaces in Paper and Obsidian', async () => {
  const css = [
    'src/app/components/SceneTopBar/SuperAgentShellCapsule.scss',
    'src/app/components/panels/base/BrowserPreviewPanel.scss',
  ].map(file => compile(resolve(file)).css).join('\n');
  const themes = (['light', 'dark'] as const).map(mode => {
    const colors = flintColors[mode];
    const tokens = skinPackage(mode, { schema: 'flint.skin', version: 1, name: mode, appearance: mode, colors }, mode)
      .renderers!['theme-tokens']!.settings.tokens;
    return `.theme-${mode}{${Object.entries(tokens).map(([name, value]) => name + ':' + value).join(';')}}`;
  }).join('\n');
  const scratch = mkdtempSync(resolve(tmpdir(), 'flint-shell-contrast-'));
  try {
    const file = resolve(scratch, 'contrast.html');
    writeFileSync(file, `<!doctype html><style>${themes}\n${css}</style><main>
      <div class="sa-shell-inbox">
        <span class="sa-shell-inbox__title">Inbox</span>
        <button class="sa-shell-inbox__open-btn">Open</button>
        <button class="sa-shell-inbox__item"><span class="sa-shell-inbox__item-title">Title</span></button>
        <button class="sa-shell-inbox__mini-btn sa-shell-inbox__mini-btn--primary">Approve</button>
      </div>
      <div class="openbitfun-browser-preview__overlay">
        <p class="openbitfun-browser-preview__overlay-title">Error</p>
        <p class="openbitfun-browser-preview__overlay-desc">Detail</p>
      </div></main><pre id="result"></pre><script>
      const main = document.querySelector('main'), pairs = [];
      function pair(label, foreground, surface) {
        pairs.push([main.className + '/' + label, getComputedStyle(main.querySelector(foreground)).color,
          getComputedStyle(main.querySelector(surface)).backgroundColor]);
      }
      for (const mode of ['light', 'dark']) {
        main.className = 'theme-' + mode;
        pair('inbox', '.sa-shell-inbox__title', '.sa-shell-inbox');
        pair('open', '.sa-shell-inbox__open-btn', '.sa-shell-inbox');
        pair('title', '.sa-shell-inbox__item-title', '.sa-shell-inbox__item');
        pair('approval', '.sa-shell-inbox__mini-btn', '.sa-shell-inbox__mini-btn');
        pair('error', '.openbitfun-browser-preview__overlay-title', '.openbitfun-browser-preview__overlay');
        pair('detail', '.openbitfun-browser-preview__overlay-desc', '.openbitfun-browser-preview__overlay');
      }
      document.getElementById('result').textContent = JSON.stringify(pairs);
      </script>`);
    const { text } = await runBrowserFixture(browser!, file);
    const pairs: [string, string, string][] = JSON.parse(text);
    expect(pairs).toHaveLength(12);
    for (const [label, ink, backdrop] of pairs) {
      const surface = new Color(backdrop);
      expect(surface.alpha, label).toBe(1);
      expect(new Color(ink).contrast(surface, 'WCAG21'), label + ': ' + ink + ' on ' + backdrop).toBeGreaterThanOrEqual(4.5);
    }
  } finally {
    await cleanupBrowserFixture(scratch);
  }
}, BROWSER_FIXTURE_TEST_TIMEOUT_MS);
