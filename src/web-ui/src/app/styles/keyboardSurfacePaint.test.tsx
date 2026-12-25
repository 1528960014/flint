// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import Color from 'colorjs.io';
import { getBuiltinAppearance } from '@/infrastructure/appearance/builtins/catalog';
import { compile } from 'sass';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BROWSER_FIXTURE_LAUNCH_TIMEOUT_MS, BROWSER_FIXTURE_TEST_TIMEOUT_MS, browserFixtureFlags,
} from '@/infrastructure/visual-skin/browser-fixture.test-support';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const browser = (process.env.OPENBITFUN_TEST_BROWSER ? [process.env.OPENBITFUN_TEST_BROWSER] : [
  ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
    .filter((dir): dir is string => Boolean(dir))
    .flatMap(dir => [join(dir, 'Google/Chrome/Application/chrome.exe'), join(dir, 'Microsoft/Edge/Application/msedge.exe')]),
  '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/microsoft-edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
]).find(existsSync);

const fromHere = createRequire(import.meta.url);
let ui: typeof import('@openbitfun/ui');
let styles: string;

// Use the same installed CDP driver as scripts/test-browser-snapshot.mjs.
// The dump fixture cannot activate a background window or send a trusted Tab.
// Load puppeteer-core via its native ESM entrypoint so transitive yargs@17
// resolves `./yargs.mjs` instead of the extensionless CJS `./yargs` file that
// fails under Node 26's stricter `"type": "module"` require rules.
async function launchBrowser() {
  const e2e = createRequire(resolve('../../tests/e2e/package.json'));
  const wdio = createRequire(e2e.resolve('@wdio/cli'));
  const pkgPath = wdio.resolve('puppeteer-core/package.json');
  const esmEntry = join(dirname(pkgPath), 'lib/esm/puppeteer/puppeteer-core.js');
  const mod = await import(/* @vite-ignore */ pathToFileURL(esmEntry).href);
  const puppeteer = mod.default ?? mod;
  return puppeteer.launch({ executablePath: browser, headless: 'new', args: browserFixtureFlags(),
    timeout: BROWSER_FIXTURE_LAUNCH_TIMEOUT_MS });
}
let instance: Awaited<ReturnType<typeof launchBrowser>>;

// These probes run in Chromium, not jsdom. No fixture rules draw a ring or size a grid item.
function browserProbes() {
  function find(selector: string) {
    const node = document.querySelector<HTMLElement>(selector);
    if (!node) throw new Error('Missing fixture element: ' + selector);
    return node;
  }
  function focus(selector: string) {
    const node = find(selector);
    node.focus({ preventScroll: true });
    if (!node.matches(':focus-visible')) throw new Error('No keyboard-visible focus on ' + selector + ' (active: ' + document.activeElement?.tagName + ', page focused: ' + document.hasFocus() + ')');
    document.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish());
    return node;
  }
  function color(token: string, owner: HTMLElement = document.body) {
    const probe = document.createElement('span');
    probe.style.color = 'var(--openbitfun-color-' + token + ')';
    owner.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  }
  function ring(node: Element, pseudo?: string) {
    const s = getComputedStyle(node, pseudo);
    return { style: s.outlineStyle, color: s.outlineColor, width: s.outlineWidth, offset: s.outlineOffset };
  }
  const root = getComputedStyle(document.documentElement);
  const width = root.getPropertyValue('--openbitfun-focus-width').trim();
  const outside = { style: 'solid', color: color('focus-ring'), width, offset: root.getPropertyValue('--openbitfun-focus-offset').trim() };
  const inside = { ...outside, offset: '-' + width };
  return { find, focus, color, ring, outside, inside };
}

// Serialize the actual package markup, including portalled Dialog surfaces.
// Geometry, computed styles, keyboard modality and pixels are measured in Chromium.
function renderSurfaces(markup: ReactNode): string {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    act(() => root.render(markup));
    return document.body.innerHTML;
  } finally {
    act(() => root.unmount());
    host.remove();
  }
}

async function paint<T>(
  markup: ReactNode, measure: (page: ReturnType<typeof browserProbes>) => T,
  { width = 1024, preset = 'flint-paper', pointer = '', screenshot = false } = {},
) {
  const page = await instance.newPage();
  try {
    await page.setViewport({ width, height: 720 });
    const { mode, renderers } = getBuiltinAppearance(preset)!;
    const { tokens, scopes } = renderers!['theme-tokens']!.settings;
    const chrome = Object.entries(scopes?.chrome ?? {}).map(([k, v]) => `${k}:${v};`).join('');
    await page.setContent(`<!doctype html><html data-openbitfun-design-system-root data-color-scheme="${mode}"
      data-openbitfun-appearance-mode="${mode}" data-openbitfun-appearance="${preset}">
      <meta charset="utf-8"><style>${styles}\n[data-openbitfun-theme-scope="chrome"]{${chrome}}</style>
      <body>${renderSurfaces(markup)}</body></html>`);
    // The theme adapter installs the stock root variables inline, above stylesheet defaults.
    await page.evaluate((vars: Record<string, string>) => {
      for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
    }, tokens);
    const cdp = await page.target().createCDPSession();
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (pointer) await page.click(pointer);
    else await page.keyboard.press('Tab');
    const value: T = await page.evaluate(`(${measure})((${browserProbes})())`);
    return { value, screenshot: screenshot ? Buffer.from(await page.screenshot({ type: 'png' })) : undefined };
  } finally {
    await page.close();
  }
}

describe.skipIf(!browser)(browser ? 'keyboard surface paint' : 'keyboard surface paint (skipped: Chrome/Edge/Chromium unavailable)', () => {
  beforeAll(async () => {
    // Vitest aliases UI imports to source CSS modules. Use matching markup AND CSS
    // from the existing production package rather than guessing its generated classes.
    const uiCss = fromHere.resolve('@openbitfun/ui/styles.css');
    ui = fromHere(join(dirname(uiCss), 'index.js'));
    const sheets = [
      fromHere.resolve('@openbitfun/design-tokens/tokens.css'),
      fromHere.resolve('@openbitfun/theme-openbitfun/themes.css'),
      uiCss,
      ...['flintGeometry.css', 'flintCraft.css', 'prismOptics.css'].map(name => resolve('src/infrastructure/appearance/flint', name)),
    ].map(file => readFileSync(file, 'utf8'));
    const scss = (file: string) => compile(resolve('src/app', file), {
      importers: [{ findFileUrl: url => url.startsWith('@/') ? pathToFileURL(resolve('src', url.slice(2))) : null }],
    }).css;
    styles = [...sheets,
      scss('styles/global.scss'), readFileSync(resolve('src/app/styles/components/forms.css'), 'utf8'),
      scss('components/SceneBar/SceneBar.scss'), scss('components/NavBar/NavBar.scss'), scss('components/NavPanel/NavPanel.scss'),
      scss('global-search/GlobalSearchRoot.scss'),
    ].join('\n');
    instance = await launchBrowser();
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);

  afterAll(async () => { await instance?.close(); });

  it('paints native and compound controls on the visible owner without moving the field', async () => {
    const { Input, ActionItem, TabGroup, Menu, MenuItem, Listbox, ListboxOption } = ui;
    const { value: p } = await paint(<>
      <button id="native">Save</button>
      <nav className="openbitfun-nav-bar"><button className="openbitfun-nav-bar__btn">Back</button></nav>
      <Menu><MenuItem>Open</MenuItem></Menu>
      <Listbox><ListboxOption value="recent">Recent</ListboxOption></Listbox>
      <input className="form-input" placeholder="Name" />
      <label className="form-file"><input type="file" /><span className="form-file-label">Choose file</span></label>
      <Input aria-label="Project" />
      <header className="openbitfun-scene-bar"><TabGroup className="openbitfun-scene-bar__tabs" size="sm"
        items={[{ value: 'home', label: 'Home' }]} /></header>
      <aside className="openbitfun-nav-panel">
        <button className="openbitfun-nav-panel__item">Workspace</button>
        <ActionItem>Session</ActionItem>
      </aside>
    </>, ({ find, focus, color, ring, outside, inside }) => {
      const native = ring(focus('#native'));
      const nav = ring(focus('.openbitfun-nav-bar__btn'));
      const item = focus('[role=menuitem]');
      const menuRow = ring(item.closest('[data-openbitfun-component="action-item"]')!);
      const option = ring(focus('[role=option]'));
      const field = find('.form-input');
      const top = field.getBoundingClientRect().top;
      const shadow = getComputedStyle(field).boxShadow;
      focus('.form-input');
      const s = getComputedStyle(field);
      const legacy = { ring: ring(field), moved: field.getBoundingClientRect().top - top, addedShadow: s.boxShadow !== shadow,
        border: s.borderTopColor, background: s.backgroundColor, placeholder: getComputedStyle(field, '::placeholder').color,
        opacity: getComputedStyle(field, '::placeholder').opacity };
      focus('[type=file]');
      const file = ring(find('.form-file-label'));
      const input = focus('[data-openbitfun-component="input"] input');
      const fieldOwner = ring(input.parentElement!);
      const editor = ring(input);
      const tab = focus('[role=tab]');
      const tabRing = ring(tab, '::before');
      const tabContent = getComputedStyle(tab, '::before').content;
      const tabButton = ring(tab);
      const sidebar = ring(focus('.openbitfun-nav-panel__item'));
      const trigger = focus('aside [data-openbitfun-part="trigger"]');
      const action = find('aside [data-openbitfun-component="action-item"]');
      return { outside, inside, native, nav, menuRow, option, legacy, file, fieldOwner, editor, tabRing, tabContent, tabButton, sidebar,
        wrapper: ring(action), trigger: ring(trigger), wrapperShadow: getComputedStyle(action).boxShadow,
        activeBorder: color('field-border-active'), fieldBackground: color('field-background'), placeholder: color('field-placeholder') };
    });
    expect(p.native).toEqual(p.outside);
    for (const ring of [p.nav, p.menuRow, p.option]) expect(ring).toEqual(p.inside);
    expect(p.legacy).toEqual({ ring: p.outside, moved: 0, addedShadow: false, border: p.activeBorder,
      background: p.fieldBackground, placeholder: p.placeholder, opacity: '1' });
    expect(p.file).toEqual(p.outside);
    expect(p.fieldOwner).toEqual(p.outside);
    expect(p.editor.style).toBe('none');
    expect(p.tabRing).toEqual(p.inside);
    expect(['normal', 'none']).not.toContain(p.tabContent);
    expect(p.tabButton.style).toBe('none');
    expect(p.sidebar).toEqual(p.inside);
    expect(p.wrapper).toEqual(p.inside);
    expect(p.wrapperShadow).toBe('none');
    expect(p.trigger.style).toBe('none');
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);

  it('does not draw a keyboard ring on a clicked sidebar button', async () => {
    const { value } = await paint(<aside className="openbitfun-nav-panel">
      <button className="openbitfun-nav-panel__item">Workspace</button>
    </aside>, ({ find, ring }) => {
      const button = find('button');
      return { focused: button.matches(':focus'), keyboard: button.matches(':focus-visible'), outline: ring(button).style };
    }, { pointer: 'button' });
    expect(value).toEqual({ focused: true, keyboard: false, outline: 'none' });
  });

  it('spans and centers the nested empty status across the two-column overview', async () => {
    const { ScrollArea } = ui;
    const { value: p } = await paint(<main className="global-search-modal-content" style={{ height: 400 }}>
      <section className="global-search global-search--modal">
        <ScrollArea className="global-search__results" role="grid" data-search-state="default" data-search-view="overview">
          <div role="row"><div role="gridcell"><div role="status" className="global-search__empty">No results</div></div></div>
        </ScrollArea>
      </section>
    </main>, ({ find }) => {
      const grid = find('[role=grid]');
      const bounds = grid.getBoundingClientRect();
      const s = getComputedStyle(grid);
      const status = find('[role=status]').getBoundingClientRect();
      return { columns: s.gridTemplateColumns.split(' ').length, height: bounds.height,
        leftGap: status.left - bounds.left - parseFloat(s.paddingLeft),
        rightGap: bounds.right - parseFloat(s.paddingRight) - status.right,
        centerDelta: (status.top + status.bottom - bounds.top - bounds.bottom) / 2 };
    });
    expect(p.columns).toBe(2);
    expect(p.height).toBeGreaterThan(200);
    for (const gap of [p.leftGap, p.rightGap, p.centerDelta]) expect(Math.abs(gap)).toBeLessThanOrEqual(1);
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);

  it('keeps shared empty-state text and actions within a narrow pane', async () => {
    const { Empty, Button } = ui;
    const { value } = await paint(<aside style={{ width: 200 }}>
      <Empty title="No projects" description={'LongUnbrokenProjectName'.repeat(4)}
        actions={<><Button>Open project</Button><Button>Create project</Button></>} />
    </aside>, ({ find, color }) => {
      const root = find('[data-openbitfun-component="empty"]'), title = find('[data-openbitfun-part="title"]');
      const desc = find('[data-openbitfun-part="description"]'), buttons = root.querySelectorAll('button');
      return { fits: root.scrollWidth <= root.clientWidth && desc.scrollWidth <= desc.clientWidth,
        weighted: Number(getComputedStyle(title).fontWeight) > Number(getComputedStyle(desc).fontWeight),
        ink: getComputedStyle(title).color, secondary: color('content-secondary'),
        wraps: buttons[1].getBoundingClientRect().top >= buttons[0].getBoundingClientRect().bottom };
    });
    expect(value).toMatchObject({ fits: true, weighted: true, wraps: true, ink: value.secondary });
  });

  it('keeps all footer keycaps visible within the narrow modal, including wrapped hints', async () => {
    const { Button, KeyHint } = ui;
    const hints = [[['↑↓', 'PgUp/PgDn'], 'Navigate'], [['↵'], 'Open'], [['Esc'], 'Close']] as const;
    const { value: p } = await paint(<main className="global-search-modal-content">
      <section className="global-search global-search--modal">
        <footer className="global-search__footer">
        <div className="global-search__diagnostics"><Button size="xs" variant="text">Some search sources are unavailable</Button></div>
        <span className="global-search__footer-keys" aria-hidden="true">
          {hints.map(([keys, label]) => <span key={label} className="global-search__footer-hint">
            {keys.map(key => <KeyHint key={key}>{key}</KeyHint>)} {label}
          </span>)}
        </span></footer>
      </section>
    </main>, ({ find }) => {
      const footer = find('footer').getBoundingClientRect();
      const borderProbe = document.createElement('span');
      borderProbe.style.borderTop = '1px solid var(--flint-hairline-elevated)';
      document.body.append(borderProbe);
      const border = getComputedStyle(borderProbe).borderTopColor;
      borderProbe.remove();
      return { border, keys: Array.from(document.querySelectorAll<HTMLElement>('footer kbd'), key => {
        const r = key.getBoundingClientRect(), hint = key.parentElement!.getBoundingClientRect(), s = getComputedStyle(key);
        return { text: key.textContent, visible: key.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
          width: r.width, height: r.height, top: r.top, border: s.borderTopColor, borderWidth: parseFloat(s.borderTopWidth),
          fits: hint.left >= Math.max(0, footer.left) - 1 && hint.right <= Math.min(innerWidth, footer.right) + 1 &&
            r.top >= footer.top - 1 && r.bottom <= footer.bottom + 1 };
      }) };
    }, { width: 320 });
    expect(p.keys.map(k => k.text)).toEqual(hints.flatMap(([keys]) => [...keys]));
    for (const key of p.keys) {
      expect(key, key.text ?? '').toMatchObject({ visible: true, fits: true, border: p.border });
      expect(Math.min(key.width, key.height, key.borderWidth)).toBeGreaterThan(0);
    }
    expect(new Set(p.keys.map(k => Math.round(k.top))).size).toBeGreaterThan(1);
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);

  it.each(['flint-prism-obsidian', 'flint-prism-warm', 'flint-prism-crystal', 'flint-prism-alabaster'])(
    'retains readable button ink and keyboard focus with every Prism accent setting (%s)', async preset => {
      const { Button } = ui;
      const { value } = await paint(<main style={{ backgroundColor: 'var(--openbitfun-color-surface-raised)' }}>
        {[undefined, 'hover', 'active'].map(state => <Button key={state ?? 'rest'} variant="primary"
          data-openbitfun-preview-state={state}>Open</Button>)}
      </main>, ({ find, focus, ring }) => {
        const first = focus('button');
        return ['follow', 'cobalt', 'iris', 'amber', 'mono'].map(tone => {
          document.documentElement.setAttribute('data-flint-prism-accent', tone);
          // Flush the new cascade and sample settled, not interpolated, colors.
          find('main').getBoundingClientRect();
          document.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish());
          const controls = Array.from(document.querySelectorAll('button'), button => {
            // The native button is transparent; ::before paints each state.
            return { ink: getComputedStyle(button).color, fill: getComputedStyle(button, '::before').backgroundColor };
          });
          return { tone, controls, host: getComputedStyle(find('main')).backgroundColor, focus: ring(first).color };
        });
      }, { preset });
      const over = (css: string, base: Color) => {
        const color = new Color(css).to('srgb'), opacity = color.alpha;
        color.alpha = 1;
        return base.mix(color, opacity, { space: 'srgb' });
      };
      for (const { tone, controls, host, focus } of value) {
        const base = new Color(host).to('srgb');
        expect(over(focus, base).contrast(base, 'WCAG21'), tone).toBeGreaterThanOrEqual(3);
        for (const { ink, fill } of controls) {
          const bg = over(fill, base);
          expect(over(ink, bg).contrast(bg, 'WCAG21'), tone).toBeGreaterThanOrEqual(4.5);
        }
      }
    }, BROWSER_FIXTURE_TEST_TIMEOUT_MS,
  );

  it.each(['flint-obsidian', 'flint-prism-obsidian', 'openbitfun-monochrome'])(
    'separates dark menu and dialog surfaces with a painted 1px edge (%s)', async preset => {
      const { Dialog, DialogBody, Menu, MenuItem } = ui;
      const { value, screenshot } = await paint(
        <Dialog open onOpenChange={() => {}} aria-label="Actions"
          data-openbitfun-theme-scope={preset === 'openbitfun-monochrome' ? 'chrome' : undefined}>
          <DialogBody><Menu aria-label="Files" data-openbitfun-native-webview-occlusion><MenuItem>Open project</MenuItem></Menu></DialogBody>
        </Dialog>,
        ({ find, color }) => {
          // Sample settled, untransformed borders, away from antialiased corners.
          document.getAnimations().forEach(a => { if (a.effect?.getTiming().iterations !== Infinity) a.finish(); });
          return ['dialog', 'menu'].map(role => {
            const node = find(`[role="${role}"]`), s = getComputedStyle(node), r = node.getBoundingClientRect();
            return { role, style: s.borderLeftStyle, width: s.borderLeftWidth, color: s.borderLeftColor,
              edge: color('border-strong', node), radius: s.borderTopLeftRadius, shadow: s.boxShadow,
              localRaised: color('surface-raised', node), fill: s.backgroundColor,
              x: Math.round(r.left), y: Math.floor(r.top + r.height / 2) };
          });
        }, { preset, screenshot: true },
      );
      const { data, info } = await sharp(screenshot!).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      const pixel = (x: number, y: number) => {
        const at = (y * info.width + x) * info.channels;
        return new Color('srgb', [data[at] / 255, data[at + 1] / 255, data[at + 2] / 255]);
      };
      for (const surface of value) {
        expect(surface).toMatchObject({ style: 'solid', width: '1px', color: surface.edge });
        expect(parseFloat(surface.radius)).toBeGreaterThan(0);
        expect(surface.shadow).not.toBe('none');
        const fill = new Color(surface.fill).to('srgb'), raised = new Color(surface.localRaised).to('srgb');
        fill.coords.forEach((c, i) => expect(c).toBeCloseTo(raised.coords[i], 3));
        expect(fill.alpha).toBeCloseTo(surface.role === 'menu' ? 0.96 : 1, 2);
        expect(pixel(surface.x, surface.y).contrast(pixel(surface.x + 2, surface.y), 'WCAG21'), surface.role)
          .toBeGreaterThanOrEqual(3);
      }
    }, BROWSER_FIXTURE_TEST_TIMEOUT_MS,
  );

  it.each(['flint-paper', 'flint-obsidian'])('paints the active descendant inside its card or row while the query retains focus (%s)', async preset => {
    const { ActionCard, SearchField } = ui;
    const { value: p, screenshot } = await paint(<main className="global-search-modal-content">
      <section className="global-search global-search--modal">
        <div className="global-search__query-system-shell"><SearchField className="global-search__query--system"
          role="combobox" aria-label="Search" variant="embedded" aria-activedescendant="card-cell" /></div>
        <div role="grid" className="global-search__results">
          <div role="row"><div role="gridcell" id="card-cell"><ActionCard className="global-search__action-card" selected>Terminal</ActionCard></div></div>
          <div role="row"><div role="gridcell"><button className="global-search__result is-selected">Selected row</button></div></div>
          <div role="row"><div role="gridcell"><button className="global-search__result">Other row</button></div></div>
        </div>
      </section>
    </main>, ({ find, focus, color, ring, inside }) => {
      const input = focus('[role=combobox]');
      const shell = getComputedStyle(find('.global-search__query-system-shell'));
      return { inside, selection: color('selection-surface'), divider: shell.borderBottomColor, dividerWidth: parseFloat(shell.borderBottomWidth),
        embedded: ring(input.parentElement!), editor: ring(input),
        selected: ['.global-search__action-card', '.is-selected'].map(selector => {
          const node = find(selector), r = node.getBoundingClientRect();
          return { ring: ring(node), background: getComputedStyle(node).backgroundColor,
            x: Math.floor(r.left + r.width / 2), y: Math.floor(r.top + parseFloat(inside.width) / 2) };
        }), other: ring(find('.global-search__result:not(.is-selected)')) };
    }, { preset, screenshot: true });
    expect(p.divider).toBe(p.inside.color);
    expect(p.dividerWidth).toBeGreaterThan(0);
    expect(p.embedded.style).toBe('none');
    expect(p.editor.style).toBe('none');
    expect(p.other.style).toBe('none');
    const { data, info } = await sharp(screenshot!).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    for (const item of p.selected) {
      expect(item.ring).toEqual(p.inside);
      expect(item.background).toBe(p.selection);
      // Read the middle of the top edge, inside the border box and clear of text/corner antialiasing.
      const at = (item.y * info.width + item.x) * info.channels;
      expect(`rgb(${[...data.subarray(at, at + 3)].join(', ')})`).toBe(p.inside.color);
    }
  }, BROWSER_FIXTURE_TEST_TIMEOUT_MS);
});
