// Live H/P/F use a real pointer/keyboard. NA cells are named, not fake
// disabled or focusable versions of static parts. No screenshots in metric windows.
import assert from 'node:assert/strict';
import { createServer as httpServer } from 'node:http';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { createServer } from 'vite';
import { checkControls } from './probes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), project = path.resolve(here, '../../../../..');
const args = process.argv.slice(2), incoming = args.find(s => s.startsWith('--before='))?.slice(9);
if (args.some(s => s !== '--checks-only' && !s.startsWith('--before='))) throw Error('Usage: gallery.mjs [--before=<snapshot>] [--checks-only]');
const root = incoming ? path.resolve(incoming) : project;
const temp = await mkdtemp(path.join(os.tmpdir(), 'flint-b-gallery-'));
const out = path.resolve(process.env.FLINT_POLISH_OUTPUT_DIR || path.join(project, 'docs/polish/lane-B'), incoming ? 'before' : 'after');
const fixture = path.relative(project, here).split(path.sep).join('/');
const slot = s => '[data-slot="' + s + '"]';
const cols = ['hover', 'press', 'focus', 'disabled', 'loading', 'empty', 'error', 'long'];
const heads = ['H · 悬停', 'P · 按下', 'F · 键盘', 'D · 禁用', 'L · 加载', 'E · 空内容', 'err · 失败', '长文'];
const parts = ['Button', 'Input', 'Textarea', 'Checkbox', 'Switch', 'Slider', 'Select', 'NativeSelect', 'Command', 'Kbd', 'Badge', 'Card', 'Avatar', 'Progress', 'ScrollArea', 'Table', 'Separator', 'EmptyState', 'ErrorCard', 'Skeleton', 'ConnectionBanner', 'SidebarFrame', 'SplitPane', 'ModalShell'];
const staticParts = new Set(['Kbd', 'Badge', 'Avatar', 'Progress', 'Separator', 'Skeleton']);
const neutral = {
  Slider: { empty: '最小值不是空' }, Checkbox: { empty: '未勾选不是空' }, Switch: { empty: '关闭不是空' },
  ScrollArea: { disabled: '不禁阅读' }, Kbd: { loading: '无异步值', error: '无错误通道' },
  Separator: { loading: '无异步值', empty: '无数据值', error: '无错误通道' },
  Skeleton: { empty: '无结果用 EmptyState', error: '失败用 ErrorCard' },
  EmptyState: { error: '失败不是零条结果' }, ErrorCard: { empty: '成功或无错误时省略' },
  ConnectionBanner: { empty: '连接就绪时由宿主省略' },
};
const targets = {
  Button: ['button'], Input: ['input'], Textarea: ['textarea'], Checkbox: [slot('checkbox')], Switch: [slot('switch')],
  Slider: [slot('slider-thumb'), slot('slider-thumb'), 'input[type=range]'], Select: [slot('select-trigger')],
  NativeSelect: ['select'], Command: [slot('command-item'), slot('command-item'), slot('command-input')],
  ScrollArea: [slot('scroll-area-viewport'), slot('scroll-area-thumb'), slot('scroll-area-viewport')],
  Table: ['tbody tr', 'button', 'button'],
};
const frame = p => p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
let vite, http, browser;
try {
  if (incoming) {
    const dest = path.join(root, fixture); await mkdir(dest, { recursive: true });
    for (const f of ['controls.html', 'controls.tsx']) await cp(path.join(here, f), path.join(dest, f));
  }
  await mkdir(out, { recursive: true });
  vite = await createServer({ root, configFile: false, envDir: false, cacheDir: path.join(temp, 'vite'), clearScreen: false,
    plugins: [react(), tailwindcss()], resolve: { alias: { '@': path.join(root, 'src') }, dedupe: ['react', 'react-dom'] },
    optimizeDeps: { entries: [fixture + '/controls.html'] },
    server: { middlewareMode: true, host: '127.0.0.1', hmr: false, ws: false, watch: null,
      fs: { allow: [root, path.join(project, '../../node_modules'), path.join(temp, 'vite')] } },
  });
  http = httpServer(vite.middlewares);
  await new Promise((ok, fail) => http.once('error', fail).listen(0, '127.0.0.1', ok));
  const origin = 'http://127.0.0.1:' + http.address().port;
  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 312, height: 192 }, deviceScaleFactor: 1,
    locale: 'zh-CN', timezoneId: 'UTC', colorScheme: 'light', serviceWorkers: 'block' });
  await ctx.route('**/*', r => {
    const url = new URL(r.request().url());
    if (url.origin !== origin) return r.abort('blockedbyclient');
    if (url.pathname === '/fixture-pending-image') return; // pending until its sample unmounts
    return r.continue();
  });
  await ctx.routeWebSocket('**/*', () => {});
  const page = await ctx.newPage(); page.setDefaultTimeout(4500);
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin + '/' + fixture + '/controls.html' + (incoming ? '?before' : ''), { waitUntil: 'networkidle' });
  await page.getByTestId('save').waitFor(); await page.evaluate(() => document.fonts.ready);
  if (!args.includes('--checks-only')) {
    let table = '<tr><th>部件</th>' + heads.map(t => '<th>' + t + '</th>').join('') + '</tr>';
    let count = 0;
    for (const name of parts) {
      let row = '<tr><th>' + name + '</th>';
      for (const [i, col] of cols.entries()) {
        const na = neutral[name]?.[col] ?? (staticParts.has(name) && i < 4 ? (i === 2 ? '语义可读，不设焦点站' : '纯展示，无独立操作') : undefined);
        if (na) { row += '<td>NA · ' + na + '</td>'; continue; }
        await page.mouse.move(0, 0); await page.evaluate(([n, c]) => window.laneShow(n, c), [name, col]); await frame(page);
        if (i < 3) {
          const selectors = targets[name] ?? ['button'], s = selectors[i] ?? selectors[0];
          const el = page.locator(s).first();
          if (name === 'ScrollArea' && col === 'press') await page.locator(slot('scroll-area-viewport')).hover();
          if (col === 'focus') {
            for (let tab = 0; tab < 8; tab++) {
              await page.keyboard.press('Tab');
              if (await el.evaluate(e => e === document.activeElement || e.contains(document.activeElement))) break;
            }
            assert.ok(await el.evaluate(e => e === document.activeElement || e.contains(document.activeElement)), name + ' not reachable by Tab');
          } else {
            await el.hover();
            if (col === 'press') {
              await page.mouse.down();
              if (name === 'Slider' || name === 'ScrollArea') {
                const b = await el.boundingBox(); if (b) await page.mouse.move(b.x + b.width / 2 + (name === 'Slider' ? 18 : 0), b.y + b.height / 2 + (name === 'ScrollArea' ? 14 : 0));
              }
              await page.waitForTimeout(150); // held-down evidence, outside the perf sampler
            }
          }
        }
        if (name === 'Button' && col === 'long' && !incoming) {
          await page.keyboard.press('Tab');
          await page.locator(slot('overflow-tooltip')).waitFor();
        }
        const png = await page.screenshot();
        row += '<td><img alt="' + name + ' · ' + heads[i] + '" src="data:image/png;base64,' + png.toString('base64') + '"></td>';
        count++;
        if (col === 'press') await page.mouse.up();
      }
      table += row + '</tr>';
    }
    const atlas = await ctx.newPage(); await atlas.setViewportSize({ width: 1976, height: 720 });
    await atlas.setContent('<meta charset="utf-8"><style>*{box-sizing:border-box}body{font:16px system-ui;margin:12px;background:#faf8f3;color:#29251d}h1{font-size:22px}table{table-layout:fixed;border-collapse:collapse;width:100%}td,th{border:1px solid #cfcac1;padding:3px;text-align:center}td{font-size:13px;color:#59544c}img{display:block;width:100%}th:first-child{width:148px}th{font-size:14px}</style><h1>Arc B / ' +
      (incoming ? '接棒前' : '接棒后') + ' · 24 部件 × 8 态</h1><p>Paper · Chromium 真实控件。容器的操作态拍摄子控件；NA 不制造焦点或假按钮。NativeSelect 的系统菜单不作像素对比。</p><table>' + table + '</table>');
    await atlas.evaluate(() => Promise.all(Array.from(document.images, img => img.decode())));
    await atlas.screenshot({ path: path.join(out, 'controls.png'), fullPage: true }); await atlas.close();
    console.log(count + ' captured cells + ' + (parts.length * 8 - count) + ' explicit NA');
  }
  if (!incoming) {
    await page.setViewportSize({ width: 960, height: 740 }); await page.evaluate(() => window.laneShow('bench'));
    const result = await checkControls(page);
    await writeFile(path.join(out, 'probes.json'), JSON.stringify({ browser: browser.version(), ...result }, null, 2) + '\n');
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close(); if (http?.listening) await new Promise(resolve => http.close(resolve));
  await vite?.close(); await rm(temp, { recursive: true, force: true, maxRetries: 4 });
}
